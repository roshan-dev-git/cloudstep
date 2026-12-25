import { tick, type State } from '../model'
import { tickBalancing } from './balancing'
import { tickCompute } from './compute'
import { tickGuest } from './guest'
import { tickIam } from './iam'
import { tickNetwork } from './network'
import { tickRds } from './rds'
import { tickS3 } from './s3'
import { tickStorage } from './storage'
import { tickItems } from '../svc'

/** Advances every service. Returns the same object when nothing changed. */
export const tickAll = (s: State, now = Date.now()): State => [tick, tickCompute, tickGuest, tickNetwork, tickStorage, tickS3, tickBalancing, tickRds, tickIam, tickItems].reduce((next, step) => step(next, now), s)
