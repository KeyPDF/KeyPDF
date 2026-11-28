// Shared Firebase init for the KeyPDF Enterprise platform.
// Imported as a module by index.html (auth state) and dashboard.html (full app).
import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.16.0/firebase-app.js';
import {
  getAuth, onAuthStateChanged, GoogleAuthProvider, signInWithPopup,
  signInWithRedirect, getRedirectResult,
  createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut
} from 'https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js';
import {
  getFirestore, initializeFirestore, doc, getDoc, setDoc, deleteDoc, updateDoc, deleteField, collection, query, where, getDocs, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js';

export const firebaseConfig = {
  apiKey: 'AIzaSyAv0uEPhEh9KCew1398MfbOX9bAioouu2E',
  authDomain: 'keypdf-enterprise.firebaseapp.com',
  projectId: 'keypdf-enterprise',
  storageBucket: 'keypdf-enterprise.firebasestorage.app',
  messagingSenderId: '378253889807',
  appId: '1:378253889807:web:5cd3833226857c3200ae7a',
  measurementId: 'G-TQFYY8DQ8J'
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
// Force long-polling for Firestore instead of the default WebChannel streaming
// transport. The streaming channel is silently blocked by many networks (local
// dev tunnels, ad-blockers, corporate proxies), where getDocs() hangs for
// MINUTES before falling back — the "Loading…" that never finishes. Long-polling
// is plain XHR/fetch and works everywhere; the small extra request overhead is
// irrelevant for a low-traffic dashboard.
export const db = initializeFirestore(app, { experimentalForceLongPolling: true });

export {
  onAuthStateChanged, GoogleAuthProvider, signInWithPopup,
  signInWithRedirect, getRedirectResult,
  createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut,
  doc, getDoc, setDoc, deleteDoc, updateDoc, deleteField, collection, query, where, getDocs, serverTimestamp
};

// Google sign-in that works across privacy-strict browsers: try the popup
// (instant, no navigation) and fall back to a full-page redirect when the
// browser blocks the popup (Firefox strict, Safari, mobile). Redirect result
// is completed by onAuthStateChanged after the round-trip.
export async function signInWithGoogle() {
  const provider = new GoogleAuthProvider();
  try {
    await signInWithPopup(auth, provider);
    return { method: 'popup' };
  } catch (e) {
    const c = (e && e.code) || '';
    if (c.includes('popup-blocked') || c.includes('popup-closed') ||
        c.includes('cancelled-popup') || c.includes('operation-not-supported')) {
      await signInWithRedirect(auth, provider);
      return { method: 'redirect' };
    }
    throw e;
  }
}

// Generate a KeyPDF publishable key: kp_pub_<24 url-safe chars>.
// "pub" (Stripe pk_-style) says what it is: a public identifier that ships in
// customer HTML, domain-locked via keyMeta — NOT a secret. Keys issued before
// the rename start with kp_live_ and keep working (nothing checks the prefix;
// the key string is just a Firestore doc id).
export function generateApiKey() {
  // 18 random bytes → exactly 24 base64url chars (144 bits of entropy).
  // Map +/ to the url-safe -_ (do NOT drop them — dropping shortens the key
  // and throws away entropy). CSPRNG via crypto.getRandomValues.
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  const b64 = btoa(String.fromCharCode.apply(null, bytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return 'kp_pub_' + b64.slice(0, 24);
}

// Random url-safe id for team docs and invite tokens (144 bits entropy).
export function randomId(prefix) {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  const b64 = btoa(String.fromCharCode.apply(null, bytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return (prefix || '') + b64.slice(0, 24);
}
