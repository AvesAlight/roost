// Entry point for the github plugins: importing it registers them.
// Load it via plugin_paths to run a copy of this directory.
import { registerPlugin } from '../../plugin-api.js'
import { GitHubPrsPlugin } from './prs-plugin.js'
import { GitHubIssuesPlugin } from './issues-plugin.js'
import { GitHubNewIssuesPlugin } from './new-issues-plugin.js'
import { GitHubNewPrsPlugin } from './new-prs-plugin.js'
import { GitHubCommitsPlugin } from './commits-plugin.js'

registerPlugin('github-prs', (defaultChannel, log) => new GitHubPrsPlugin(defaultChannel, log), 'watches PR activity for tracked PR numbers')
registerPlugin('github-issues', (defaultChannel, log) => new GitHubIssuesPlugin(defaultChannel, log), 'watches issue activity for tracked issue numbers')
registerPlugin('github-new-issues', (defaultChannel, log) => new GitHubNewIssuesPlugin(defaultChannel, log), 'announces new GitHub issues in watched repos')
registerPlugin('github-new-prs', (defaultChannel, log) => new GitHubNewPrsPlugin(defaultChannel, log), 'announces new GitHub PRs from non-agent authors')
registerPlugin('github-commits', (defaultChannel, log) => new GitHubCommitsPlugin(defaultChannel, log), 'announces commits to watched repos/branches/paths')
