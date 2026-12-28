import { runPlugin } from '@antumi/plugin-sdk'
import manifest from '../manifest.json' with { type: 'json' }
import { createSchedules } from './archive.js'
import { createPages } from './pages.js'
import { createTools } from './tools.js'

runPlugin({ manifest, tools: createTools(), pages: createPages(), schedules: createSchedules() })
