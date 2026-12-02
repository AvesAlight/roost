// Entry point for the circleci plugin: importing it registers it.
// Load it via plugin_paths to run a copy of this directory.
import { registerPlugin } from '../../plugin-api.js'
import { CircleCiPlugin } from './circleci-plugin.js'

registerPlugin('circleci', (defaultChannel, log) => new CircleCiPlugin(defaultChannel, log), 'follows the CircleCI pipeline for a commit sha (workflow results, approval holds)')
