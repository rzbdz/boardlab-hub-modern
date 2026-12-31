import { cp, mkdir, rm } from 'node:fs/promises'
import { build } from 'esbuild'

// The page supplies React and boardlab/ui; the bundle carries only this module's code and assets.
const pageProvided = ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'boardlab/ui']

await rm('ui', { recursive: true, force: true })
await mkdir('ui/assets', { recursive: true })
await build({
  entryPoints: ['src/frontend.tsx'],
  outfile: 'ui/frontend.js',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  jsx: 'automatic',
  target: 'es2022',
  minify: true,
  external: pageProvided,
})
await cp('src/frontend.css', 'ui/frontend.css')
await cp('src/assets', 'ui/assets', { recursive: true })
