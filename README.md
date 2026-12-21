# MontiVerse GitLab Pipeline trigger action

Based upon https://github.com/digital-blueprint/gitlab-pipeline-trigger-action, adapted for the MontiVerse

Triggers the MontiVerse pipeline (using its pipeline inputs `PROJECT`, `BRANCH`, `BRANCHES` and `USE_DEFAULT_BRANCHES`),
 waits for it to complete and fetches the `REPORT.md` artifact of the `montiverse_report` job of its child pipeline.
The report is written into the job summary, available as `pretty_output`
 and posted as a comment on the PR `pr_number` (replacing the previous MontiVerse comment).
Without `pr_number`, the open PR containing `sha` is used (if one exists, disable via `find_pr: false`).

```yaml
permissions:
  contents: read
  pull-requests: write
  statuses: write
steps:
  - uses: MontiCore/MontiVerseAction@ci
    with:
      host: 'git.rwth-aachen.de'
      trigger_token: ${{ secrets.MONTIVERSE_TRIGGER_TOKEN }}
      access_token: ${{ secrets.MONTIVERSE_ACCESS_TOKEN }}
      id: '91803'
      ref: 'main'
      project: 'cd4analysis'
      branch: ${{ github.event.pull_request.head.ref }}
      sha: ${{ github.event.pull_request.head.sha }}
      pr_number: ${{ github.event.pull_request.number }}
```
