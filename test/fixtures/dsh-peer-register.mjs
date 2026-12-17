import { register } from 'node:module'

register(new URL('./dsh-peer-loader.mjs', import.meta.url))
