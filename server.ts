import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import Stripe from 'stripe';
import dotenv from 'dotenv';
import cors from 'cors';
import * as admin from 'firebase-admin';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Initialize Firebase Admin
let firebaseAdminApp: admin.app.App | null = null;

const getFirebaseAdmin = () => {
  if (!firebaseAdminApp) {
    // Read config to get project ID
    try {
      const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
      const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      
      firebaseAdminApp = admin.initializeApp({
        projectId: config.projectId,
      });
      console.log('Firebase Admin initialized with project:', config.projectId);
    } catch (error) {
      console.error('Error initializing Firebase Admin:', error);
      // Fallback or rethrow? Let's try to initialize with env if possible
      if (!admin.apps.length) {
        firebaseAdminApp = admin.initializeApp();
      } else {
        firebaseAdminApp = admin.app();
      }
    }
  }
  return firebaseAdminApp;
};

let stripeClient: Stripe | null = null;

const getStripe = () => {
  if (!stripeClient) {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) {
      throw new Error('STRIPE_SECRET_KEY is not set in the environment variables.');
    }
    stripeClient = new Stripe(key);
  }
  return stripeClient;
};

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(cors());

// Request logger for API diagnostic
app.use('/api', (req, res, next) => {
  console.log(`[API Request] ${req.method} ${req.originalUrl} from ${req.ip}`);
  next();
});

async function startServer() {
  
  // Webhook needs raw body for signature verification
  app.post('/api/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    const sig = req.headers['stripe-signature'];
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    let event;

    try {
      const stripe = getStripe();
      if (webhookSecret && sig) {
        event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
      } else {
        event = JSON.parse(req.body);
      }
    } catch (err: any) {
      console.error(`Webhook Error: ${err.message}`);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (event?.type === 'checkout.session.completed') {
      const session = event.data.object as Stripe.Checkout.Session;
      const bookingId = session.metadata?.bookingId;

      if (bookingId) {
        console.log(`Payment successful for booking: ${bookingId}`);
        try {
          getFirebaseAdmin();
          const db = admin.firestore();
          await db.collection('bookings').doc(bookingId).update({
            depositPaid: true,
            status: 'confirmed'
          });
          console.log(`Successfully updated booking ${bookingId} to confirmed/paid`);
        } catch (error) {
          console.error('Error updating booking in Firestore:', error);
        }
      }
    }

    res.json({ received: true });
  });

  app.use(express.json());

  // API Routes
  app.get('/api/health', (req, res) => {
    console.log('[Server] Health check');
    res.json({ status: 'ok', time: new Date().toISOString() });
  });

  app.get('/api/ping', (req, res) => {
    console.log('[Server] Ping from', req.ip);
    res.json({ 
      message: 'pong', 
      timestamp: new Date().toISOString(),
      server: 'Sora Core Express Server'
    });
  });

  app.get('/api/test', (req, res) => {
    console.log('[Server] Test route reached');
    res.json({ message: 'API is reachable' });
  });

  // WordPress GraphQL Proxy to bypass CORS and handle Basic Auth
  app.post('/api/wordpress-proxy', async (req, res) => {
    // Priority: User's confirmed URL
    let wpUrl = process.env.VITE_WORDPRESS_API_URL || 'https://sorasuchi.wasmer.app/graphql';
    
    // Normalize and clean
    wpUrl = wpUrl.trim().replace(/\.+$/, ''); 
    
    // Force transition to new host if the environment variable is still pointing to the old one
    if (wpUrl.includes('sorasuchi.ct.ws') || wpUrl.includes('massive-paint.localsite.io')) {
      console.log(`WordPress Proxy: Redirecting from old host ${wpUrl} to new wasmer.app host`);
      wpUrl = 'https://sorasuchi.wasmer.app/graphql';
    }
    
    console.log(`WordPress Proxy: Starting fetch sequence for: ${wpUrl}`);

    const body = req.body || {};
    if (!body.query) {
      console.warn('WordPress Proxy: Received request with no query in body.');
    }

    // Normalize URL
    if (!wpUrl.toLowerCase().includes('graphql') && !wpUrl.includes('wp-json')) {
      wpUrl = wpUrl.endsWith('/') ? `${wpUrl}graphql` : `${wpUrl}/graphql`;
    }

    const authUser = process.env.WP_AUTH_USER;
    const authPass = process.env.WP_AUTH_PASS;
    
    // Base headers
    const getBaseHeaders = () => ({
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/plain, */*',
      'User-Agent': req.headers['user-agent'] || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      'Cache-Control': 'no-cache',
      'Pragma': 'no-cache',
    });

    const attempts: { url: string; status: number; method: string; contentType?: string; error?: string }[] = [];

    const tryFetch = async (url: string, silent: boolean = false): Promise<Response | null> => {
      try {
        const h: Record<string, string> = getBaseHeaders();
        if (authUser && authPass) {
          h['Authorization'] = `Basic ${Buffer.from(`${authUser}:${authPass}`).toString('base64')}`;
        }

        if (!silent) console.log(`WordPress Proxy: Connection attempt to ${url}...`);
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), silent ? 6000 : 15000); 
        
        // Build request options
        const fetchOptions: any = {
          method: 'POST',
          headers: {
            ...h,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
          redirect: 'follow'
        };

        // Try to add Origin/Referer safely
        try {
          const urlObj = new URL(url);
          fetchOptions.headers['Origin'] = urlObj.origin;
          fetchOptions.headers['Referer'] = urlObj.origin + '/';
        } catch (e) {
          // Ignore URL parse errors
        }
        
        const response = await fetch(url, fetchOptions);
        
        clearTimeout(timeoutId);
        
        const contentType = response.headers.get('content-type') || '';
        const isJson = contentType.includes('application/json');

        if (!response.ok || !isJson) {
          const errorText = await response.text().catch(() => 'No error body');
          const statusPrefix = response.ok ? '200 OK' : `Status ${response.status}`;
          
          attempts.push({ 
            url, 
            status: response.status, 
            method: 'POST', 
            contentType,
            error: `${statusPrefix}. Body: ${errorText.substring(0, 150).replace(/\s+/g, ' ')}...` 
          });
          
          if (!silent) console.warn(`WordPress Proxy: POST ${url} failed validation (${statusPrefix}, ${contentType})`);
          
          // Enhanced Fallback Logic
          const shouldFallback = !isJson || 
                                 response.status === 405 || 
                                 response.status === 404 || 
                                 response.status === 503 || 
                                 response.status === 403 || 
                                 response.status === 500;

          if (shouldFallback) {
            try {
              const getUrl = new URL(url);
              // Only append query if it's a simple search or fetch
              if (body.query && body.query.length < 2000) {
                getUrl.searchParams.append('query', body.query);
                if (body.variables) getUrl.searchParams.append('variables', JSON.stringify(body.variables));
              }
              if (body.variables) getUrl.searchParams.append('variables', JSON.stringify(body.variables));
              
              const getController = new AbortController();
              const getTimeoutId = setTimeout(() => getController.abort(), 10000);
              
              if (!silent) console.log(`WordPress Proxy: Attempting GET fallback for ${url}...`);
              const getRes = await fetch(getUrl.toString(), {
                method: 'GET',
                headers: { 
                  ...getBaseHeaders(),
                  'Authorization': h['Authorization'] || '',
                  'Referer': getUrl.origin + '/',
                },
                signal: getController.signal,
                redirect: 'follow'
              });
              clearTimeout(getTimeoutId);
              
              const getContentType = getRes.headers.get('content-type') || '';
              if (getRes.ok && getContentType.includes('application/json')) {
                attempts.push({ url: getUrl.toString(), status: getRes.status, method: 'GET', contentType: getContentType });
                if (!silent) console.log(`WordPress Proxy: GET fallback Success!`);
                return getRes;
              }
              const getText = await getRes.text().catch(() => 'No body');
              attempts.push({ 
                url: getUrl.toString(), 
                status: getRes.status, 
                method: 'GET', 
                contentType: getContentType,
                error: `GET fallback failed. Body: ${getText.substring(0, 100).replace(/\s+/g, ' ')}...` 
              });
            } catch (err: any) {
              attempts.push({ url, status: 0, method: 'GET_ERROR', error: err.message });
            }
          }
        } else {
          attempts.push({ url, status: response.status, method: 'POST', contentType });
          if (!silent) console.log(`WordPress Proxy: POST ${url} Success (JSON)!`);
          return response;
        }
        
        return null;
      } catch (e: any) {
        if (!silent) console.error(`WordPress Proxy: Error fetching ${url}:`, e.message);
        attempts.push({ url, status: 0, method: 'ERROR', error: e.message });
        return null;
      }
    };

    // 1. Try primary URL
    let finalResponse = await tryFetch(wpUrl);

    // 2. If failed, try fallbacks
    if (!finalResponse) {
      const isLocalUrl = wpUrl.includes('localhost') || wpUrl.includes('127.0.0.1') || wpUrl.includes('.local') || wpUrl.includes('localsite.io');
      
      if (isLocalUrl) {
        console.warn(`WordPress Proxy: URL ${wpUrl} is unreachable (likely an expired LocalWP Live Link). Falling back to mock data.`);
      } else {
        const urlObj = new URL(wpUrl);
        const baseUrl = `${urlObj.protocol}//${urlObj.host}`;
        const httpBaseUrl = `http://${urlObj.host}`;
        
        const fallbacks = [
          wpUrl.includes('?') ? `${wpUrl}&graphql=1` : `${wpUrl}?graphql=1`,
          wpUrl.replace(/\/graphql\/?$/, '/?graphql'),
          wpUrl.replace(/\/graphql\/?$/, '/index.php?graphql'),
          wpUrl.replace(/\/graphql\/?$/, '/wp-json/wp/v2/posts'), 
          `${baseUrl}/graphql`,
          `${baseUrl}/?graphql`,
          `${baseUrl}/index.php?graphql=1`,
          `${baseUrl}/wp-json/graphql`,
          baseUrl, 
          `${httpBaseUrl}/graphql`,
          `${httpBaseUrl}/?graphql`,
        ].filter(Boolean).filter(u => u !== wpUrl && !attempts.some(a => a.url === u)) as string[];

        console.log(`WordPress Proxy: Trying ${fallbacks.length} fallback URLs:`, fallbacks);

        for (const fallbackUrl of fallbacks) {
          finalResponse = await tryFetch(fallbackUrl, true);
          if (finalResponse) {
            console.log(`WordPress Proxy: Fallback Success at ${fallbackUrl}`);
            break;
          }
        }
      }
    }

    if (!finalResponse) {
      console.warn('WordPress Proxy: All connection attempts failed. Details:');
      console.table(attempts);
      return res.status(502).json({ 
        error: 'WordPress site unreachable', 
        details: 'All GraphQL connection attempts failed.',
        attempts: attempts
      });
    }

    try {
      const contentType = finalResponse.headers.get('content-type') || '';
      
      if (!contentType.includes('application/json')) {
        const text = await finalResponse.text().catch(() => 'Unreadable body');
        console.error(`WordPress Proxy: Received non-JSON response (${contentType || 'no type'}):`, text.substring(0, 200));
        
        // If it's HTML, it's likely a holding page or error page from the host
        return res.status(502).json({ 
          error: 'Invalid response from WordPress', 
          details: `WordPress site returned ${contentType || 'non-JSON content'} instead of GraphQL JSON. This often happens if the site is down or a proxy is misconfigured.`,
          bodyPreview: text.substring(0, 200)
        });
      }

      const data = await finalResponse.json();
      return res.json(data);
    } catch (e: any) {
      console.error('WordPress Proxy: JSON parse error', e.message);
      return res.status(502).json({ 
        error: 'Failed to parse WordPress response', 
        details: e.message 
      });
    }
  });

  // Stripe Checkout Session
  app.post('/api/create-checkout-session', async (req, res) => {
    try {
      const stripe = getStripe();
      const { bookingId, amount, name, email } = req.body;

      if (!bookingId || amount === undefined || amount === null) {
        return res.status(400).json({ error: 'Missing booking details' });
      }

      // Use APP_URL from environment (provided by platform), fallback to VITE_APP_URL, then localhost
      const baseUrl = process.env.APP_URL || process.env.VITE_APP_URL || 'http://localhost:3000';
      // Ensure no trailing slash for consistency
      const sanitizedBaseUrl = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;

      const session = await stripe.checkout.sessions.create({
        payment_method_types: ['card'],
        line_items: [
          {
            price_data: {
              currency: 'gbp',
              product_data: {
                name: `Booking Deposit for ${name}`,
                description: `Booking ID: ${bookingId}`,
              },
              unit_amount: Math.round(amount * 100), // in pence
            },
            quantity: 1,
          },
        ],
        mode: 'payment',
        success_url: `${sanitizedBaseUrl}/dashboard?success=true&booking_id=${bookingId}`,
        cancel_url: `${sanitizedBaseUrl}/dashboard?canceled=true`,
        customer_email: email,
        metadata: {
          bookingId,
        },
      });

      res.json({ id: session.id, url: session.url });
    } catch (error: any) {
      console.error('Stripe error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Global Error Handler - Moved to end
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error('SERVER ERROR:', err);
    res.status(500).json({ error: 'Internal Server Error', details: err.message });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    console.log('Starting server in DEVELOPMENT mode');
    try {
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
      
      // Catch-all for development (Express 5 uses regex for wildcards)
      app.get(/^(?!\/api).*/, async (req, res, next) => {
        const url = req.originalUrl;
        try {
          const indexPath = path.resolve(__dirname, 'index.html');
          let html = fs.readFileSync(indexPath, 'utf-8');
          html = await vite.transformIndexHtml(url, html);
          res.status(200).set({ 'Content-Type': 'text/html' }).end(html);
        } catch (e) {
          next(e);
        }
      });
    } catch (e) {
      console.error('FAILED TO CREATE VITE SERVER:', e);
      process.exit(1);
    }
  } else {
    console.log('Starting server in PRODUCTION mode');
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get(/^(?!\/api).*/, (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  console.log('[Server] Initializing listeners...');
  if (process.env.NODE_ENV !== 'production' || !process.env.VERCEL) {
    app.listen(PORT, '0.0.0.0', () => {
      console.log('================================================');
      console.log(`🚀 SERVER RUNNING ON http://localhost:${PORT}`);
      console.log(`🌍 ACCESSIBLE ON http://0.0.0.0:${PORT}`);
      console.log('✅ API Routes: /api/health, /api/ping, /api/test, /api/wordpress-proxy');
      console.log('================================================');
    });
  }
}

export default app;

process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[UNHANDLED REJECTION]:', reason);
});

startServer().catch(err => {
  console.error('CRITICAL SERVER STARTUP ERROR:', err);
});
