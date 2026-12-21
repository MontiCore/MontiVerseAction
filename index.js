const core = require('@actions/core');
const github = require('@actions/github');
const process = require("node:process");

// Hidden marker to find (and replace) a previous MontiVerse comment on a PR
const COMMENT_MARKER = '<!-- MontiVerse Result -->';
// Final GitLab pipeline states (see https://docs.gitlab.com/ee/api/pipelines.html#list-project-pipelines)
const FINAL_STATES = ['failed', 'success', 'canceled', 'skipped'];

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const isSha = (sha) => /^[a-fA-F0-9]{40}$/.test(sha);

const fetchGitLab = async (url, token, accept = 'application/json') => {
    const response = await fetch(url, {
        method: 'GET',
        headers: {
            'PRIVATE-TOKEN': token,
            'Accept': accept,
        },
    });
    if (!response.ok) {
        if (response.status === 401)
            throw new Error(`Unauthorized: invalid/expired access token was used (${url}).`);
        throw new Error(`GitLab API returned status code ${response.status} (${url}).`);
    }
    return response;
};

const updateCommitStatus = async (octokit, owner, repo, sha, state, target_url) => {
    if (!octokit || !isSha(sha)) return;
    try {
        await octokit.rest.repos.createCommitStatus({
            owner: owner,
            repo: repo,
            sha: sha,
            state: state,
            target_url: target_url,
            context: 'montiverse'
        });
    } catch (e) {
        console.warn("Unable to write commit status ", e.message);
    }
};

/**
 * Polls the (parent) pipeline until it reaches a final state
 */
const pollPipeline = async (api, token, pipelineId, webUrl) => {
    let retryCount = 5; // in case of connection errors, retry again later
    while (true) {
        await wait(15000);
        try {
            const data = await (await fetchGitLab(`${api}/pipelines/${pipelineId}`, token)).json();
            core.setOutput("status", data.status);
            console.log(`Pipeline status: ${data.status} (${webUrl})`);
            if (FINAL_STATES.includes(data.status))
                return data.status;
        } catch (error) {
            console.warn(error);
            if (--retryCount <= 0) throw error;
        }
    }
};

/**
 * Fetches the report artifact of the report job within the child pipeline (triggered by the bridge job)
 */
const fetchReport = async (host, api, token, pipelineId, reportJob, reportFile) => {
    const bridges = await (await fetchGitLab(`${api}/pipelines/${pipelineId}/bridges?per_page=100`, token)).json();
    for (const bridge of bridges) {
        const child = bridge.downstream_pipeline;
        if (!child) continue;
        const childApi = `https://${host}/api/v4/projects/${child.project_id}`;
        // jobs are sorted by ID in descending order (newest first), i.e. the first match is the latest (retried) job
        const jobs = await (await fetchGitLab(`${childApi}/pipelines/${child.id}/jobs?per_page=100`, token)).json();
        const job = jobs.find(j => j.name === reportJob);
        if (!job) continue;
        const artifact = await fetchGitLab(`${childApi}/jobs/${job.id}/artifacts/${encodeURI(reportFile)}`, token, '*/*');
        return { report: await artifact.text(), url: job.web_url };
    }
    throw new Error(`No job '${reportJob}' found in the child pipelines of pipeline ${pipelineId}.`);
};

/**
 * Creates or updates the MontiVerse comment on a PR
 */
const commentOnPR = async (octokit, owner, repo, prNumber, body) => {
    const comments = await octokit.paginate(octokit.rest.issues.listComments, {
        owner, repo, issue_number: prNumber, per_page: 100
    });
    const previous = comments.reverse().find(c => c.body && c.body.includes(COMMENT_MARKER));
    if (previous) {
        await octokit.rest.issues.updateComment({ owner, repo, comment_id: previous.id, body });
        console.log(`Updated comment ${previous.html_url}`);
    } else {
        const { data } = await octokit.rest.issues.createComment({ owner, repo, issue_number: prNumber, body });
        console.log(`Created comment ${data.html_url}`);
    }
};

/**
 * Finds an open PR containing the given commit (e.g. for push events)
 */
const findPR = async (octokit, owner, repo, sha) => {
    const { data } = await octokit.rest.repos.listPullRequestsAssociatedWithCommit({ owner, repo, commit_sha: sha });
    const pr = data.find(p => p.state === 'open' && `${p.base.repo.owner.login}/${p.base.repo.name}` === `${owner}/${repo}`);
    return pr ? pr.number : undefined;
};

const buildInputs = () => {
    const inputs = JSON.parse(core.getInput('inputs') || '{}');
    if (core.getInput('project')) inputs.PROJECT = core.getInput('project');
    if (core.getInput('branch')) inputs.BRANCH = core.getInput('branch');
    if (core.getInput('branches')) inputs.BRANCHES = core.getInput('branches');
    if (core.getInput('use_default_branches')) inputs.USE_DEFAULT_BRANCHES = core.getBooleanInput('use_default_branches');
    return inputs;
};

async function run() {
    const host = encodeURIComponent(core.getInput('host'));
    const projectId = encodeURIComponent(core.getInput('id'));
    const api = `https://${host}/api/v4/projects/${projectId}`;
    const triggerToken = core.getInput('trigger_token');
    const accessToken = core.getInput('access_token');
    const ref = core.getInput('ref');
    const reportJob = core.getInput('report_job');
    const reportFile = core.getInput('report_file');
    let prNumber = core.getInput('pr_number');
    const sha = core.getInput('sha');
    const [owner, repo] = core.getInput("repository").split("/", 2);
    const githubToken = core.getInput('github_token') || process.env.GITHUB_TOKEN;
    const octokit = githubToken ? github.getOctokit(githubToken) : undefined;
    const inputs = buildInputs();

    // Trigger pipeline
    console.log(`Triggering pipeline ${projectId} with ref ${ref} on ${host} with inputs ${JSON.stringify(inputs)}!`);
    // https://docs.gitlab.com/ee/api/pipeline_triggers.html#trigger-a-pipeline-with-a-token
    const response = await fetch(`${api}/trigger/pipeline`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            token: triggerToken,
            ref: ref,
            inputs: inputs,
        }),
    });
    if (!response.ok) {
        let errorMessage = `GitLab API returned status code ${response.status}: ${await response.text()}`;
        if (response.status === 404) {
            errorMessage = "The specified resource does not exist, or an invalid/expired trigger token was used.";
        }
        return core.setFailed(errorMessage);
    }
    const data = await response.json();
    const webUrl = data.web_url;
    core.setOutput("id", data.id);
    core.setOutput("status", data.status);
    core.setOutput("web_url", webUrl);
    core.saveState("cancelURL", `${api}/pipelines/${data.id}/cancel`);
    console.log(`Pipeline id ${data.id} triggered! See ${webUrl} for details.`);
    await updateCommitStatus(octokit, owner, repo, sha, 'pending', webUrl);

    let status;
    try {
        status = await pollPipeline(api, accessToken, data.id, webUrl);
    } catch (error) {
        await updateCommitStatus(octokit, owner, repo, sha, 'failure', webUrl);
        return core.setFailed(error.message);
    }
    const success = status === 'success';

    // Fetch the report
    let report;
    try {
        const result = await fetchReport(host, api, accessToken, data.id, reportJob, reportFile);
        report = result.report;
        core.setOutput('report_url', result.url);
    } catch (error) {
        console.warn(error);
        report = `No MontiVerse report available (${error.message}).`;
    }
    const pretty = `${success ? ':heavy_check_mark: Changes pass the MontiVerse' : `:x: The MontiVerse pipeline ${status}`} ([pipeline](${webUrl}))\n\n`
        + `<details${success ? '' : ' open'}><summary>MontiVerse report</summary>\n\n${report}\n\n`
        + `The MontiVerse is a collection of (internal and public) language projects.</details>\n${COMMENT_MARKER}`;
    core.setOutput('pretty_output', pretty);
    await core.summary.addRaw(pretty).addEOL().write();

    if (!prNumber && octokit && isSha(sha) && core.getBooleanInput('find_pr')) {
        try {
            prNumber = await findPR(octokit, owner, repo, sha);
            console.log(prNumber ? `Found PR #${prNumber} for ${sha}` : `No open PR found for ${sha}`);
        } catch (error) {
            core.warning(`Unable to find a PR for ${sha}: ${error.message}`);
        }
    }
    if (prNumber) {
        try {
            if (!octokit) throw new Error('No github_token available');
            await commentOnPR(octokit, owner, repo, Number(prNumber), pretty);
        } catch (error) {
            core.warning(`Unable to comment on PR #${prNumber}: ${error.message}`);
        }
    }

    await updateCommitStatus(octokit, owner, repo, sha, success ? 'success' : 'failure', webUrl);
    if (!success)
        core.setFailed(`MontiVerse did not succeed: pipeline ${status} (${webUrl})`);
}

run().catch(error => core.setFailed(error.message));
