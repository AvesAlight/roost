// Entry point for the linear plugins: importing it registers them and
// provides the PR -> Linear issue channel lookup github-prs routes with.
// Load it via plugin_paths to run a copy of this directory.
import { PR_CHANNEL_LINKS, provide, registerPlugin } from '../../plugin-api.js'
import { LinearIssuesPlugin } from './issues-plugin.js'
import { LinearNewIssuesPlugin } from './new-issues-plugin.js'
import { LinearPrChannelLinks } from './pr-links.js'

registerPlugin('linear-issues', (defaultChannel, log) => new LinearIssuesPlugin(defaultChannel, log), 'watches Linear issue activity for tracked issue keys')
registerPlugin('linear-new-issues', (defaultChannel, log) => new LinearNewIssuesPlugin(defaultChannel, log), 'announces new Linear issues in watched teams')
provide(PR_CHANNEL_LINKS, new LinearPrChannelLinks())
