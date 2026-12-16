// Cloudflare Pages Function for /__/auth/*: proxies Firebase's sign-in helpers so sign-in stays on
// this origin (see shared/authProxy.ts). Only this path runs code; every other request is served as
// a static file. To fall back to the copies in public/__/auth/, delete this file and redeploy.
//
// Keep this folder free of anything but route files: every file under functions/ becomes a route.
import { proxyFirebaseAuth } from '../../../shared/authProxy';

export const onRequest = ({ request }: { request: Request }): Promise<Response> => proxyFirebaseAuth(request);
