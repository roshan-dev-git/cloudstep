import { tick, type State } from '../model'
import { tickBalancing } from './balancing'
import { tickIam } from './iam'
import { tickRds } from './rds'
import { tickStorage } from './storage'

/** Advances every service. Returns the same object when nothing changed. */
export const tickAll = (s: State, now = Date.now()): State => [tick, tickStorage, tickBalancing, tickRds, tickIam].reduce((next, step) => step(next, now), s)
