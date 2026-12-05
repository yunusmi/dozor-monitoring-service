// Astro config of the public status page (T-091): every page is rendered on demand by the Node adapter's standalone server
// (`node dist/server/entry.mjs`, HOST and PORT from the environment). Runtime settings: see .env.example.
import node from '@astrojs/node';
import { defineConfig } from 'astro/config';

export default defineConfig({ output: 'server', adapter: node({ mode: 'standalone' }) });
