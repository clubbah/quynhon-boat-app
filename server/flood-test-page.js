/**
 * The flood map at its hidden test addresses: /next-floods, /vi/next-floods ...
 *
 * The page is built in its own project and copied here ready-made, one file
 * per language in server/views/next-floods/, with its scripts and map data in
 * public/flood/. Don't edit those files here: the next copy overwrites them.
 */
import path from 'path';
import { VIEWS_DIR } from './render.js';

/** The file to send for a request path, or null if it isn't a flood test address. */
export function floodTestPage(reqPath) {
  const m = /^\/(?:(vi|ko|zh|ja)\/)?next-floods\/?$/.exec(reqPath);
  return m && path.join(VIEWS_DIR, 'next-floods', `${m[1] || 'en'}.html`);
}
