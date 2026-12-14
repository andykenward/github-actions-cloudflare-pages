import * as Effect from 'effect/Effect'

import {runAction} from '@/common/errors.js'

import {DeleteLayer, run} from './main.js'

// oxlint-disable-next-line effecttsgo/strict-effect-provide
await runAction(run.pipe(Effect.provide(DeleteLayer)))
