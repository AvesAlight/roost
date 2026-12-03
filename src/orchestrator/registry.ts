// Side-effect import populates the registry with the shipped plugin set. Each
// bundled plugin directory registers itself from its index.ts, the same entry
// a project loads through plugin_paths. Add new built-ins here.
import { markRegisteredAsBundled } from './plugin.js'
import './plugins/github/index.js'
import './plugins/circleci/index.js'
import './plugins/linear/index.js'

markRegisteredAsBundled()
