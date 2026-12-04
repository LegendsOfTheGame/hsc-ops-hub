export const SUPABASE_URL      = 'https://cgznyjlcimsxdjdtyirj.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_3hUkDN1jGZvC4G9dM-QySA_BZiqW8az';

// hsc-post-upload on our own domain (Linkly refuses workers.dev / r2.dev)
export const UPLOAD_WORKER_URL = 'https://media.hammerstreetclean.org';

// hsc-push: the Barton side check notifications (Haven, 4 Dec 2026).
// workers.dev is fine here: nothing is shared through Linkly.
export const PUSH_WORKER_URL  = 'https://hsc-push.hammerstreetclean.workers.dev';
// Public half of the push key (VAPID). The private half is a wrangler secret.
export const VAPID_PUBLIC_KEY = 'BKB7_MfN9MOZSCCNUGgra0lnzLngGRzdbsecJjFd4ybBYnp1bfuu5Qsx7cUGrqqhcbxGlHD5WNnCjOD5Csc4d2c';
