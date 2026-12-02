import { Linking, Platform } from 'react-native';
import { GoogleSignin } from '@react-native-google-signin/google-signin';
import { ENV } from '../config/env';
import {
    getAuth,
    signOut as firebaseSignOut,
    onAuthStateChanged as firebaseOnAuthStateChanged,
    signInWithCredential,
    GoogleAuthProvider,
    getIdToken as firebaseGetIdToken,
} from '@react-native-firebase/auth';

const getExpoRedirectUri = (): string => {
    try {
        const Constants = require('expo-constants').default || require('expo-constants');
        const linkingUri: string | undefined = Constants?.linkingUri;
        if (linkingUri && linkingUri !== '://') {
            const clean = linkingUri.replace(/\/+$/, '');
            return clean.includes('/--') ? `${clean}/auth-callback` : `${clean}/--/auth-callback`;
        }
        const hostUri: string | undefined =
            Constants?.expoConfig?.hostUri ||
            Constants?.expoGoConfig?.debuggerHost;
        if (hostUri) {
            return `exp://${hostUri}/--/auth-callback`;
        }
    } catch (_) {}
    return 'shieldhire://auth-callback';
};

const parseQueryParam = (url: string, key: string): string | null => {
    const queryIdx = url.indexOf('?');
    if (queryIdx === -1) return null;
    const queryStr = url.slice(queryIdx + 1).split('#')[0];
    for (const pair of queryStr.split('&')) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx === -1) continue;
        const k = decodeURIComponent(pair.slice(0, eqIdx));
        if (k === key) {
            return decodeURIComponent(pair.slice(eqIdx + 1).replace(/\+/g, ' '));
        }
    }
    return null;
};

const decodeJwtPayload = (token: string): Record<string, any> => {
    const part = token.split('.')[1];
    if (!part) throw new Error('Malformed OAuth token');
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let bytes: number[] = [];
    for (let i = 0; i < padded.length; i += 4) {
        const b1 = chars.indexOf(padded[i]);
        const b2 = chars.indexOf(padded[i + 1]);
        const b3 = padded[i + 2] === '=' ? -1 : chars.indexOf(padded[i + 2]);
        const b4 = padded[i + 3] === '=' ? -1 : chars.indexOf(padded[i + 3]);
        bytes.push((b1 << 2) | (b2 >> 4));
        if (b3 !== -1) bytes.push(((b2 & 15) << 4) | (b3 >> 2));
        if (b4 !== -1) bytes.push(((b3 & 3) << 6) | b4);
    }
    const percentEncoded = bytes
        .map(b => '%' + ('00' + b.toString(16)).slice(-2))
        .join('');
    return JSON.parse(decodeURIComponent(percentEncoded));
};

const openGoogleOAuthModalInExpoGo = async (): Promise<{
    firebaseUser: { uid: string; email: string; displayName: string; photoURL: string };
    firebaseToken: string;
    oauthToken: string;
}> => {
    const redirectUri = getExpoRedirectUri();
    const baseUrl = (ENV.PROD_BASE_URL || 'https://shield-hire-znyu.vercel.app').replace(/\/+$/, '');
    const startUrl = `${baseUrl}/auth/google/start?redirect_uri=${encodeURIComponent(redirectUri)}`;
    console.log(`[AuthService] Opening Google OAuth modal in Expo Go -> redirect_uri: ${redirectUri}`);

    let ExpoWebBrowser: any = (globalThis as any)?.expo?.modules?.ExpoWebBrowser ?? null;
    if (!ExpoWebBrowser) {
        try {
            const expoCore = require('expo-modules-core');
            ExpoWebBrowser = expoCore?.requireOptionalNativeModule?.('ExpoWebBrowser') ?? null;
        } catch (_) {}
    }
    console.log(`[AuthService] ExpoWebBrowser native module available: ${Boolean(ExpoWebBrowser?.openAuthSessionAsync)}`);
    let callbackUrl: string | null = null;
    let linkingSub: { remove: () => void } | null = null;
    let resolveLinkPromise: ((url: string) => void) | null = null;

    const linkPromise = new Promise<string>(resolve => {
        resolveLinkPromise = resolve;
    });

    try {
        linkingSub = Linking.addEventListener('url', event => {
            if (event?.url && event.url.includes('auth-callback') && resolveLinkPromise) {
                resolveLinkPromise(event.url);
            }
        });

        if (ExpoWebBrowser && typeof ExpoWebBrowser.openAuthSessionAsync === 'function') {
            const browserPromise = ExpoWebBrowser.openAuthSessionAsync(startUrl, redirectUri, {
                preferEphemeralSession: false,
                showInRecents: true,
                createTask: Platform.OS === 'android' ? false : undefined,
            });

            const outcome: any = await Promise.race([
                browserPromise,
                linkPromise.then(url => ({ type: 'success', url })),
            ]);
            console.log(`[AuthService] OAuth browser modal outcome: ${outcome?.type || 'unknown'}`);

            if (outcome?.type === 'success' && outcome?.url) {
                callbackUrl = outcome.url;
            } else if (outcome?.type === 'dismiss' || outcome?.type === 'cancel') {
                // On Android Custom Tabs, the deep-link event can arrive milliseconds after dismiss
                const lateUrl = await Promise.race([
                    linkPromise,
                    new Promise<null>(res => setTimeout(() => res(null), 500)),
                ]);
                if (lateUrl) {
                    callbackUrl = lateUrl;
                }
            }
        } else {
            await Linking.openURL(startUrl);
            callbackUrl = await Promise.race([
                linkPromise,
                new Promise<null>((_, reject) =>
                    setTimeout(() => reject(new Error('Google Sign-In timed out waiting for browser callback.')), 120000)
                ),
            ]);
        }
    } finally {
        linkingSub?.remove();
        if (Platform.OS === 'ios' && ExpoWebBrowser?.dismissAuthSession) {
            try { ExpoWebBrowser.dismissAuthSession(); } catch (_) {}
        }
    }

    if (!callbackUrl) {
        const cancelError: any = new Error('Sign-in cancelled');
        cancelError.code = '12501';
        throw cancelError;
    }

    const oauthError = parseQueryParam(callbackUrl, 'error');
    if (oauthError) {
        if (oauthError === 'access_denied') {
            const cancelError: any = new Error('Sign-in cancelled');
            cancelError.code = '12501';
            throw cancelError;
        }
        throw new Error(`Google OAuth error: ${oauthError}`);
    }

    const oauthToken = parseQueryParam(callbackUrl, 'oauth_token');
    if (!oauthToken) {
        throw new Error('Google Sign-In did not return an authentication token.');
    }

    const payload = decodeJwtPayload(oauthToken);
    if (!payload?.email) {
        throw new Error('Verified Google account did not include an email address.');
    }

    return {
        firebaseUser: {
            uid: payload.googleId || `google_${Date.now()}`,
            email: payload.email,
            displayName: payload.name || payload.email.split('@')[0],
            photoURL: payload.picture || '',
        },
        firebaseToken: oauthToken,
        oauthToken,
    };
};

// Initialize Google Sign-In
export const initGoogleSignIn = () => {
    try {
        GoogleSignin.configure({
            webClientId: ENV.GOOGLE_WEB_CLIENT_ID || '376211888391-02rulpap4r0taldp1ml91a69dpg9gscb.apps.googleusercontent.com',
            offlineAccess: true,
        });
    } catch (err) {
        console.warn('[AuthService] GoogleSignin.configure error:', err);
    }
};

/**
 * Signs in with Google using native Google Sign-In and extracts profile info.
 * Attempts optional Firebase credential exchange without crashing if Firebase
 * Auth provider is not enabled on the Firebase project.
 */
export const signInWithGoogle = async (
    forceAccountPicker = false,
    role: 'client' | 'bouncer' = 'client'
) => {
    try {
        let isExpoGo = false;
        try {
            const Constants = require('expo-constants').default || require('expo-constants');
            isExpoGo = Constants?.appOwnership === 'expo' || Constants?.executionEnvironment === 'storeClient';
        } catch (_) {}
        if (!isExpoGo) {
            isExpoGo = typeof globalThis !== 'undefined' && Boolean((globalThis as any).__IS_EXPO_GO__);
        }

        if (isExpoGo) {
            console.log(`[AuthService] Running in Expo Go — launching Google OAuth modal for role: ${role}`);
            return await openGoogleOAuthModalInExpoGo();
        }

        // Guarantee GoogleSignin is configured before any calls
        initGoogleSignIn();

        // 1. Ensure Google Play Services are available
        await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });

        // 2. Optionally force account picker (so user can pick a different account)
        if (forceAccountPicker) {
            try { await GoogleSignin.signOut(); } catch (_) { }
        }

        // 3. Trigger the native Google Sign-In UI
        const signInResult = await GoogleSignin.signIn();
        console.log('[AuthService] Google Sign-In result:', JSON.stringify(signInResult));

        // 4. Handle cancellation across various GoogleSignin library versions
        if (
            signInResult?.type === 'cancelled' ||
            (signInResult as any)?.data?.type === 'cancelled' ||
            (signInResult as any)?.type === 'noSavedCredentialFound'
        ) {
            const cancelError: any = new Error('Sign-in cancelled');
            cancelError.code = '12501';
            throw cancelError;
        }

        if (signInResult?.type && signInResult.type !== 'success') {
            const type = (signInResult as any).type || 'unknown';
            throw new Error(`Google Sign-In failed with type: ${type}`);
        }

        // 5. Extract user info directly from Google response
        const googleUser =
            (signInResult as any)?.data?.user ||
            (signInResult as any)?.user ||
            (signInResult as any)?.data ||
            {};
        let googleIdToken: string | null | undefined =
            (signInResult as any)?.data?.idToken ||
            (signInResult as any)?.idToken;

        const email = googleUser.email || '';
        const displayName = googleUser.name || (email ? email.split('@')[0] : 'User');
        const photoURL = googleUser.photo || '';
        const uid = googleUser.id || (googleIdToken ? googleIdToken.slice(-16) : `google_${Date.now()}`);

        if (!email) {
            throw new Error('No email returned from Google Sign-In. Please check Google account permissions.');
        }

        // 6. Graceful Firebase token attempt (non-blocking fallback)
        let firebaseToken = googleIdToken || 'google_auth_token';
        let resolvedUid = uid;

        if (googleIdToken) {
            try {
                const credential = GoogleAuthProvider.credential(googleIdToken);
                const userCredential = await signInWithCredential(getAuth(), credential);
                if (userCredential?.user) {
                    resolvedUid = userCredential.user.uid || uid;
                    const token = await firebaseGetIdToken(userCredential.user);
                    if (token) firebaseToken = token;
                }
            } catch (fbErr: any) {
                console.warn('[AuthService] Firebase credential exchange bypassed (using direct Google profile):', fbErr?.message || fbErr);
            }
        }

        // Return a shape compatible with the rest of the app
        return {
            firebaseUser: {
                uid: resolvedUid,
                email,
                displayName,
                photoURL,
            },
            firebaseToken,
        };
    } catch (error: any) {
        if (error?.code === '10' || error?.message?.includes('DEVELOPER_ERROR')) {
            console.error('[AuthService] Google Sign-In DEVELOPER_ERROR (10): Google Play Services rejected app signature. Add Release SHA-1 (39:52:D4:61:30:7E:81:B4:63:BD:13:EA:7D:B5:CA:02:22:C6:33:6D) to Firebase Console.');
        }
        throw error;
    }
};

// Sign out from Google and Firebase
export const signOutUser = async () => {
    try {
        await GoogleSignin.signOut();
        await firebaseSignOut(getAuth());
    } catch (error) {
        console.error('Sign Out Error:', error);
    }
};

// Compatibility exports used by AuthContext
export { getAuth };
export const onAuthStateChanged = (authInstance: any, callback: any) =>
    firebaseOnAuthStateChanged(authInstance, callback);
export const getIdToken = (user: any) => firebaseGetIdToken(user);
export const signOut = (_authInstance: any) => firebaseSignOut(getAuth());
