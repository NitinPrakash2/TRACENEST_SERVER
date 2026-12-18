import admin from 'firebase-admin';
import { env } from './env.js';
import { AppError } from '../utils/errors.js';

let initialized = false;

export function isFirebaseConfigured() {
  return Boolean(
    env.firebase.serviceAccountJson ||
      (env.firebase.projectId && env.firebase.clientEmail && env.firebase.privateKey)
  );
}

export function getFirebaseAuth() {
  if (!isFirebaseConfigured()) {
    throw new AppError(
      'Firebase Admin is not configured. Set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY in .env.',
      503,
      'FIREBASE_NOT_CONFIGURED'
    );
  }

  if (!initialized && admin.apps.length === 0) {
    let serviceAccount;
    if (env.firebase.serviceAccountJson) {
      serviceAccount = JSON.parse(env.firebase.serviceAccountJson);
    } else {
      serviceAccount = {
        projectId: env.firebase.projectId,
        clientEmail: env.firebase.clientEmail,
        privateKey: env.firebase.privateKey,
      };
    }

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
    initialized = true;
  }

  return admin.auth();
}
