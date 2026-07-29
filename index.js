const core = require('@actions/core');
const github = require('@actions/github');
const YAML = require('yaml');
const process = require("node:process");

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const fetchGitLab = async (url, token) => {
    return await fetch(url, {
        method: 'GET',
        headers: {
            'PRIVATE-TOKEN': token,
            'Accept': 'application/json',
        },
    });
}

const checkOkay = (response) => {
    if (!response.ok) {
        let errorMessage = `GitLab API returned status code ${response.status}.`;
        if (response.status === 401) {
            errorMessage = "Unauthorized: invalid/expired access token was used.";
        }
        core.setFailed(errorMessage);
        return false;
    }
    return true;
}

const updateCommitStatus = async (octokit, owner, repo, sha, state, target_url) => {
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
        console.warn("Unable to write commit status ", e.reason);
    }
};


/**
 * GitLab pipeline status values (see https://docs.gitlab.com/ee/api/pipelines.html#list-project-pipelines):
 * - created: The pipeline has been created but has not yet been processed.
 * - preparing: The pipeline is being prepared to run.
 * - pending: The pipeline is queued and waiting for available resources to start running.
 * - waiting_for_resource: The pipeline is queued, but there are not enough resources available to start running.
 * - running: The pipeline is currently running.
 * - scheduled: The pipeline is scheduled to run at a later time.
 * - failed: The pipeline has completed running, but one or more jobs have failed.
 * - success: The pipeline has completed running, and all jobs have succeeded.
 * - canceled: The pipeline has been canceled by a user or system.
 * - skipped: The pipeline was skipped due to a configuration option or a pipeline rule.
 * - manual: The pipeline is waiting for a user to trigger it manually.
 */
const pollPipeline = async (host, projectId, token, githubToken, pipelineId, webUrl, owner, repo, sha, skippedJobNames) => {
    const octokit = github.getOctokit(process.env.GITHUB_TOKEN || 'none');

    if (/^[a-fA-F0-9]{40}$/.test(sha))
        await updateCommitStatus(octokit, owner, repo, sha, 'pending', webUrl);

    console.log(`Polling pipeline ${pipelineId} on ${host}!`);

    const url = `https://${host}/api/v4/projects/${projectId}/pipelines/${pipelineId}`;
    let status = 'pending';
    const breakStatusList = ['failed', 'success', 'canceled', 'skipped'];

    let retryCount = 5; // in case of connection errors, retry again later

    while (true) {
        // wait 15 seconds
        await wait(15000);

        try {
            const response = await fetchGitLab(url, token);

            if (!checkOkay(response)) {
                break;
            }

            const data = await response.json();

            status = data.status;
            core.setOutput("status", status);
            console.log(`Pipeline status: ${status} (${webUrl})`);

            if (breakStatusList.includes(status)) {
                console.log(`Status "${status}" detected, breaking loop!`);

                const jobsResponse = await fetchGitLab(`https://${host}/api/v4/projects/${projectId}/pipelines/${pipelineId}/jobs?include_retried=true&per_page=100`, token)
                if (!checkOkay(jobsResponse)) {
                    break;
                }
                // jobs sorted by ID in descending order (newest first).
                const jobsData = await jobsResponse.json();

                // fetch the gitlab-ci file (containing job information)
                const ymlResponse = await fetch(`https://${host}/api/v4/projects/${projectId}/repository/files/.gitlab-ci.yml/raw?ref=main`, {
                    method: 'GET',
                    headers: {
                        'PRIVATE-TOKEN': token,
                    },
                });
                if (!checkOkay(ymlResponse)) {
                    break;
                }
                // With the inputs, the yml consists of multiple files (---)
                // We take the second document
                const gitlabYml = YAML.parseAllDocuments(await ymlResponse.text())[1].toJS();

                const storedJobs = {};

                for (let job of jobsData) {
                    if (job.name in storedJobs) continue; // already
                    const jobDef = gitlabYml[job.name];
                    if (job.name === 'info') continue;
                    const jobInfo = {
                        status: job.status,
                        web_url: job.web_url,
                        github: "extends" in jobDef && jobDef.extends.endsWith('hub'),
                        prev: "unknown"
                    };
                    storedJobs[job.name] = jobInfo;
                    if (job.name === 'monticore_basic' || job.name === 'monticore') {
                        jobInfo.git = 'monticore/monticore';
                        jobInfo.github = true;
                    } else if (jobDef.variables) {
                        jobInfo.git = jobDef.variables.JOB_GIT;
                    }

                    // Only inspect the previous status IF the change breaks it
                    if (job.status === 'success') continue;

                    var projectDefaultBranch = "dev";
                    if (jobInfo.github) {
                        try {
                            // Fetch the default branch (looking at sysmlv2)
                            const projectInfoResponse = await fetch(`https://api.github.com/repos/${jobInfo.git}`, {
                                method: 'GET',
                                headers: {
                                    'Authorization': githubToken,
                                    'Accept': 'application/vnd.github+json',
                                },
                            });
                            const projectInfoResponseData = await projectInfoResponse.json();
                            projectDefaultBranch = projectInfoResponseData.default_branch;

                            // Check for latest action
                            const actionsResponse = await fetch(`https://api.github.com/repos/${jobInfo.git}/actions/runs?branch=${projectDefaultBranch}&per_page=5&status=completed`, {
                                method: 'GET',
                                headers: {
                                    'Authorization': githubToken,
                                    'Accept': 'application/vnd.github+json',
                                },
                            });
                            const actionsResponseData = await actionsResponse.json();
                            if (!actionsResponseData.workflow_runs) {
                                console.warn(`Failed to inspect previous CI of ${job.name}`)
                                console.log(actionsResponseData)
                                continue;
                            }
                            jobInfo.prev = actionsResponseData.workflow_runs[0].conclusion === 'failure' ? "fail" : "success"
                        } catch(error) {
                            console.warn("error while fetching last job from GitHub");
                            console.warn(error);
                            jobInfo.prev = "GitHub: Could not find last job";
                        }
                    } else {
                        const projectNameSpace = encodeURIComponent(jobInfo.git)
                        const projPipelinesResp = await fetchGitLab(`https://${host}/api/v4/projects/${projectNameSpace}/pipelines?ref=${projectDefaultBranch}`, token);
                        if (!checkOkay(projPipelinesResp)) {
                            console.error(`Failed to check status of project ${projectNameSpace} on branch ${projectDefaultBranch}`);
                            continue;
                        } else {
                            jobInfo.prev = "GitLab: No Job found";
                            for (let pipeline of await projPipelinesResp.json()) {
                                if (pipeline.status === 'failed')
                                    jobInfo.prev = 'fail';
                                else if (pipeline.status === 'success')
                                    jobInfo.prev = 'success';
                                else
                                    continue;
                                break;
                            }
                        }
                    }
                }

                console.log(storedJobs);

                let errorMessage = "";
                let errorTable = []
                let infoTable = []
                let failed = false;
                for (let jobKey in storedJobs) {
                    const job = storedJobs[jobKey];
                    console.log(`${jobKey}: ${job.prev} -> ${job.status}  (${job.web_url})`)
                    if (job.status !== 'success') {
                        if (job.status === 'skipped') {
                            failed = true;
                            console.warn("  Job was skipped " + jobKey);
                            core.debug(`Change could not be tested against '${jobKey}' (skipped)`)
                            infoTable.push(`| ${jobKey} | [:grey_question:](${job.web_url} "Project also does not build on its main branch")| `)
                        } else if (job.prev === 'fail') {
                            console.warn("  Job might have failed " + jobKey);
                            core.warning(`Change might have broken project '${jobKey}' (CI of project failed before)`)
                            infoTable.push(`| ${jobKey} | [:warning:](${job.web_url} "Project also does not build on its main branch")| `)
                            errorTable.push(`| ${jobKey} | [:warning:](${job.web_url} "Project also does not build on its main branch")| `)
                        } else {
                            console.error("  Job broke " + jobKey);
                            core.error(`Change broke project '${jobKey}'`)
                            errorMessage += `Job ${jobKey} failed\n`;
                            infoTable.push(`| ${jobKey} | [:x:](${job.web_url}")| `)
                            errorTable.push(`| ${jobKey} | [:x:](${job.web_url})| `)
                            failed = true;
                        }
                    } else if (skippedJobNames.includes(jobKey)) {
                        infoTable.push(`| ${jobKey} | [:fast_forward:](${job.web_url})| `)
                    } else {
                        infoTable.push(`| ${jobKey} | [:white_check_mark:](${job.web_url})| `)
                    }
                }
                const withTable = (table) => ` | Project | Status | \n |---|---| \n ${table.join('\n')}`;
                const withDetails = (summary) => `<details> <summary>${summary}</summary>\n 
${withTable(infoTable)} 

The MontiVerse is a collection of (internal and public) language projects.</details>`;
                let pretty;
                if (failed) {
                    pretty = `:x: Changes break the MontiVerse \n ${withTable(errorTable)}\n${withDetails('details')}`
                } else if (errorTable.length > 0) {
                    pretty = `:warning: Changes might break the MontiVerse \n ${withTable(errorTable)}\n${withDetails('details')}`
                } else {
                    pretty = `:heavy_check_mark: Changes pass the MontiVerse \n ${withTable(errorTable)}\n${withDetails('details')}`
                }
                core.setOutput('pretty_output', pretty);
                if (errorMessage || failed) {
                    core.setFailed('MontiVerse did not succeed: ' + errorMessage + ' (end error)');
                    if (/^[a-fA-F0-9]{40}$/.test(sha))
                        await updateCommitStatus(octokit, owner, repo, sha, 'failure', webUrl);
                } else {
                    if (/^[a-fA-F0-9]{40}$/.test(sha))
                        await updateCommitStatus(octokit, owner, repo, sha, 'success', webUrl);
                }
                await core.summary.addRaw(pretty).addEOL().write();

                break;
            }
        } catch (error) {
            console.warn("error")
            console.warn(error)
            retryCount--;
            if (retryCount <= 0) {
                core.setFailed(error.message);
                if (/^[a-fA-F0-9]{40}$/.test(sha))
                    await updateCommitStatus(octokit, owner, repo, sha, 'failure', webUrl);
                break;
            }
        }
    }

    return status;
}

async function skipJobs(variables, host, projectId, token) {
    // skip previous projects, if variable not set
    // variables = {ABC_BRANCH: "fix/pr", ABC_PROJECT: "MontiCore/monticore"}

    // fetch the gitlab-ci file (containing job information)
    const ymlResponse = await fetch(`https://${host}/api/v4/projects/${projectId}/repository/files/.gitlab-ci.yml/raw?ref=main`, {
        method: 'GET',
        headers: {
            'PRIVATE-TOKEN': token,
        },
    });
    if (!checkOkay(ymlResponse)) {
        console.warn("Failed to fetch gitlab-ci.yml to skip jobs!");
        return variables;
    }
    // With the inputs, the yml consists of multiple files (---)
    // We take the second document
    const gitlabYml = YAML.parseAllDocuments(await ymlResponse.text())[1].toJS();

    const jobIdToBranchVariable = {"monticore_basic": "MONTICORE_BRANCH"};
    const jobsToRun = []; // Marked jobs that should be run (as the project is a downstrema project)
    const jobGraph = {}; // Project -> [Downstream projects]
    const getDownstream = (key) => key in jobGraph ? jobGraph[key] : jobGraph[key] = [];
    const handleNeeds = (jobDef, jobName) => { // construct the job graph
         if ("needs" in jobDef) {
            for (let o of jobDef.needs) {
                if (typeof o === "string")
                    getDownstream(o).push(jobName);
                else if ("job" in o)
                    getDownstream(o.job).push(jobName);

            }
        }
        if ("extends" in jobDef) {
            handleNeeds(gitlabYml[jobDef.extends], jobName);
        }
    }
    // Initialize data structure
    for (let jobName in gitlabYml) {
        const jobDef = gitlabYml[jobName];
        if (typeof jobDef !== 'object') continue;
        handleNeeds(jobDef, jobName);
        if (!("variables" in jobDef  && "JOB_BRANCH" in jobDef.variables)) continue;
        // extract the BRANCH_NAME variable used
        const varName = jobDef.variables["JOB_BRANCH"].substring(1);
        jobIdToBranchVariable[jobName] = varName;
        if (varName in variables)
            jobsToRun.push(jobName);
    }
    if ("MONTICORE_BRANCH" in variables) { // the monticore/monticore_basic jobs require extra attentation
        jobsToRun.push("monticore_basic");
        jobsToRun.push("monticore_future"); // also test the "future" (prepare-next-release)
    }

    // Next: Follow downstream & mark all downstream projects by adding their name to jobsToRun
    const stack = [...jobsToRun];
    while (stack.length > 0) {
        const jobName = stack.pop();
        if (!(jobName in jobGraph)) continue; // Leaf node
        for (let downstreamName of jobGraph[jobName]) {
            if (!(jobsToRun.indexOf(downstreamName) !== -1)) {
                jobsToRun.push(downstreamName);
                stack.push(downstreamName);
            }
        }
    }
    // For each job not added to jobsToRun -> set the branch to "__skip"
    const skippedJobNames = [];
    const improvedVariables = {...variables};
    for (let jobName in jobIdToBranchVariable) {
        if (jobsToRun.indexOf(jobName) === -1) {
            console.log("skipping job ", jobName);
            improvedVariables[jobIdToBranchVariable[jobName]] = '__skip';
            skippedJobNames.push(jobName);
        }
    }

    return [improvedVariables, skippedJobNames];
}

async function run() {
    const host = encodeURIComponent(core.getInput('host'));
    const projectId = encodeURIComponent(core.getInput('id'));
    const triggerToken = core.getInput('trigger_token');
    const accessToken = core.getInput('access_token');
    const githubAccessToken = core.getInput('github_access_token');
    const ref = core.getInput('ref');
    const originalVariables = JSON.parse(core.getInput('variables'));
    const [variables, skippedJobNames] = await skipJobs(originalVariables, host, projectId, accessToken);


    // Trigger pipeline
    console.log(`Triggering pipeline ${projectId} with ref ${ref} on ${host}!`);

    try {
        const url = `https://${host}/api/v4/projects/${projectId}/trigger/pipeline`;

        // https://docs.gitlab.com/ee/api/pipeline_triggers.html#trigger-a-pipeline-with-a-token
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                token: triggerToken,
                ref: ref,
                variables: variables,
            }),
        });

        if (!response.ok) {
            let errorMessage = `GitLab API returned status code ${response.status}.`;
            if (response.status === 404) {
                errorMessage = "The specified resource does not exist, or an invalid/expired trigger token was used.";
            }
            return core.setFailed(errorMessage);
        }

        const data = await response.json();

        core.setOutput("id", data.id);
        core.setOutput("status", data.status);
        core.setOutput("web_url", data.web_url);
        core.saveState("cancelURL", `https://${host}/api/v4/projects/${projectId}/pipelines/${data.id}/cancel`);
        console.log(`Pipeline id ${data.id} triggered! See ${data.web_url} for details.`);


        const [owner, repo] = core.getInput("repository").split("/", 2);

        // poll pipeline status
        await pollPipeline(host, projectId, accessToken, githubAccessToken, data.id, data.web_url,
            owner, repo, core.getInput("sha"), skippedJobNames
        );
    } catch (error) {
        core.setFailed(error.message);
    }
}


run()
