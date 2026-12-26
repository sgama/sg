import { Hono } from 'hono';
import { createApiV1App } from './_lib/api-v1-app.js';
import { createChatApp } from './_lib/chat-app.js';

// The Worker serves only the API. wrangler.toml sets assets.run_worker_first to /api/*, so Cloudflare serves the static
// site directly and invokes this Worker for API paths alone.
const app = /** @type {Hono<{ Bindings: Env }>} */ (new Hono());
app.route('/', createChatApp());
app.route('/api/v1', createApiV1App());

export default { fetch: app.fetch };
