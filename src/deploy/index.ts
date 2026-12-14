import * as Effect from 'effect/Effect'

import {runAction} from '@/common/run.js'

import {DeployLayer, run} from './main.js'

// oxlint-disable-next-line effecttsgo/strict-effect-provide
await runAction(run.pipe(Effect.provide(DeployLayer)))
