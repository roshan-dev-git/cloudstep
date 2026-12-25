import { analytics } from './analytics'
import { containers } from './containers'
import { databaseServices } from './databases'
import { edge } from './edge'
import { foundations } from './foundations'
import { register, type Service } from './kit'
import { management } from './management'
import { messaging } from './messaging'
import { ml } from './ml'
import { monitoring } from './monitoring'
import { networking } from './network'
import { security } from './security'
import { serverless } from './serverless'
import { storageServices } from './storage'

export { tickItems } from './kit'
/** Every service that ServicePage.tsx draws. */
export const KIT: Service[] = register([...foundations, ...containers, ...serverless, ...storageServices, ...databaseServices, ...edge, ...networking, ...messaging, ...analytics, ...ml, ...monitoring, ...management, ...security])
