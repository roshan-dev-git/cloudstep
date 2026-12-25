// Publishes the original single-page app at /classic/ so none of its features are lost.
import { copyFileSync, mkdirSync } from 'node:fs'
mkdirSync('dist/classic', { recursive: true })
for (const file of ['index.html', 'cloudshell.js', 'ec2-live.js']) copyFileSync('../' + file, 'dist/classic/' + file)
