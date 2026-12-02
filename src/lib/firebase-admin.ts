import {
  cert,
  getApp,
  getApps,
  initializeApp,
  type App,
} from "firebase-admin/app";
import { getAuth, type Auth } from "firebase-admin/auth";
import { getFirestore, type Firestore } from "firebase-admin/firestore";

let authInstance: Auth | null = null;
let appInstance: App | null = null;
let firestoreInstance: Firestore | null = null;

function normalizePrivateKey() {
  const encodedPrivateKey = process.env.FIREBASE_PRIVATE_KEY_BASE64
    ? Buffer.from(process.env.FIREBASE_PRIVATE_KEY_BASE64, "base64").toString(
        "utf8",
      )
    : undefined;
  const rawPrivateKey = process.env.FIREBASE_PRIVATE_KEY?.trim()
    ? process.env.FIREBASE_PRIVATE_KEY
    : encodedPrivateKey;

  if (!rawPrivateKey) return undefined;

  const trimmedPrivateKey = rawPrivateKey.trim();
  const unquotedPrivateKey =
    (trimmedPrivateKey.startsWith('"') && trimmedPrivateKey.endsWith('"')) ||
    (trimmedPrivateKey.startsWith("'") && trimmedPrivateKey.endsWith("'"))
      ? trimmedPrivateKey.slice(1, -1)
      : trimmedPrivateKey;

  return unquotedPrivateKey.replace(/\\n/g, "\n");
}

function getAdminApp(): App {
  if (appInstance) {
    return appInstance;
  }

  if (!getApps().length) {
    const projectId =
      process.env.FIREBASE_PROJECT_ID ||
      process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    const privateKey = normalizePrivateKey();

    if (!projectId || !clientEmail || !privateKey) {
      throw new Error(
        "Firebase Admin credentials are not set. Please check FIREBASE_PROJECT_ID, NEXT_PUBLIC_FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY, or FIREBASE_PRIVATE_KEY_BASE64.",
      );
    }

    appInstance = initializeApp({
      credential: cert({
        projectId,
        clientEmail,
        privateKey,
      }),
    });
  } else {
    appInstance = getApp();
  }

  return appInstance;
}

function getAdminAuth(): Auth {
  if (authInstance) return authInstance;

  authInstance = getAuth(getAdminApp());
  return authInstance;
}

function getAdminDb(): Firestore {
  if (firestoreInstance) {
    return firestoreInstance;
  }

  firestoreInstance = getFirestore(getAdminApp());
  return firestoreInstance;
}

export const adminAuth = new Proxy({} as Auth, {
  get(target, prop, receiver) {
    const auth = getAdminAuth();
    const value = Reflect.get(auth, prop, receiver);
    if (typeof value === "function") {
      return value.bind(auth);
    }
    return value;
  },
});

export const adminDb = new Proxy({} as Firestore, {
  get(target, prop, receiver) {
    const db = getAdminDb();
    const value = Reflect.get(db, prop, receiver);
    if (typeof value === "function") {
      return value.bind(db);
    }
    return value;
  },
});
