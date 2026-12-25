import { runPlugin } from '@antumi/plugin-sdk'
import manifest from '../manifest.json' with { type: 'json' }
import { createTools } from './tools.js'

runPlugin({ manifest, tools: createTools() })
