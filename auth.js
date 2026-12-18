// Google sign-in for the vocabulary API. Same Firebase project as the Smarter Subtitles
// extension and the dictionary (dual-subs-2b0407): the API accepts its ID tokens, and only
// lets Alex's email through (ALLOWED_EMAILS in the Worker). A named app keeps the sign-in
// under its own localStorage key (firebase:authUser:<apiKey>:vocab-site).
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.0.0/firebase-app.js";
import {
  initializeAuth, browserLocalPersistence, browserPopupRedirectResolver, GoogleAuthProvider,
  signInWithPopup, signOut as fbSignOut, onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/13.0.0/firebase-auth.js";

const firebaseConfig = {
  apiKey: "AIzaSyAwUezOndGsztkWGH00Z-PqNRUnyZHouHU", // public by design; the API checks the token
  authDomain: "dual-subs-2b0407.firebaseapp.com",
  projectId: "dual-subs-2b0407",
  appId: "1:729739067887:web:134e9a9668a73c6b69f61a",
};
const app = initializeApp(firebaseConfig, "vocab-site");
const auth = initializeAuth(app, { persistence: browserLocalPersistence, popupRedirectResolver: browserPopupRedirectResolver });

/** Calls cb(user or null) now and on every sign-in or sign-out. */
export function onUser(cb) {
  return onAuthStateChanged(auth, cb);
}

/** A Firebase ID token (the SDK refreshes it near expiry; force = true fetches a fresh one). */
export async function getToken(force = false) {
  if (!auth.currentUser) throw new Error("signed out");
  return await auth.currentUser.getIdToken(force);
}

/** Google popup. Call from a tap. */
export async function signIn() {
  await signInWithPopup(auth, new GoogleAuthProvider());
}

export async function signOut() {
  await fbSignOut(auth);
}
