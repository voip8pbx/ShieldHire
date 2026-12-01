import { ENV } from '../config/env';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getAuth, getIdToken } from './authService';

const DEVELOPMENT_URL = ENV.DEV_BASE_URL;
const PRODUCTION_URL = ENV.PROD_BASE_URL;

export const BASE_URL = PRODUCTION_URL;

console.log(`[API] Using Base URL: ${BASE_URL}`);

let authToken: string | null = null;

export const setAuthToken = (token: string | null) => {
    authToken = token;
};

const PUBLIC_AUTH_PATHS = ['/auth/google', '/auth/login', '/auth/signup'];

const getHeaders = async (customHeaders: any = {}, includeAuth = true) => {
    const headers: any = {
        'Content-Type': 'application/json',
        ...customHeaders,
    };

    if (!includeAuth) {
        return headers;
    }

    if (!authToken) {
        try {
            const stored = await AsyncStorage.getItem('shield_auth_token');
            if (stored) authToken = stored;
        } catch (e) {
            // Ignore async storage error
        }
    }

    if (authToken && authToken !== 'guest_token') {
        headers['Authorization'] = `Bearer ${authToken}`;
    }
    return headers;
};

const refreshTokenIfNeeded = async () => {
    try {
        const currentUser = getAuth().currentUser;
        if (currentUser) {
            console.log('[API] Refreshing Firebase auth token on 401...');
            const freshToken = await getIdToken(currentUser);
            if (freshToken) {
                setAuthToken(freshToken);
                await AsyncStorage.setItem('shield_auth_token', freshToken);
                return freshToken;
            }
        }
    } catch (err: any) {
        console.warn('[API] Token refresh attempt failed:', err?.message || err);
    }
    return null;
};

const handleResponse = async (response: Response, url: string) => {
    const text = await response.text();
    let data;
    try {
        data = JSON.parse(text);
    } catch (e) {
        data = text;
    }

    if (!response.ok) {
        console.warn(`[API] HTTP ${response.status} from ${url}:`, typeof data === 'object' ? (data?.error || JSON.stringify(data)) : data);
        const error: any = new Error(data?.error || response.statusText || `HTTP ${response.status}`);
        error.response = {
            data: typeof data === 'object' ? data : { error: data },
            status: response.status,
        };
        throw error;
    }
    return { data };
};

// Timeout helper with AbortController so stalled sockets terminate cleanly instead of hanging
const fetchWithTimeout = async (url: string, options: any, timeout = 25000): Promise<Response> => {
    const startedAt = Date.now();
    console.log(`[API] Requesting: ${url}`);

    const hasAbortController = typeof AbortController !== 'undefined';
    const controller = hasAbortController ? new AbortController() : null;
    let timerId: ReturnType<typeof setTimeout> | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
        timerId = setTimeout(() => {
            if (controller) {
                try {
                    controller.abort();
                } catch (_) {}
            }
            console.warn(`[API] Request timed out after ${timeout}ms: ${url}`);
            reject(new Error(`Request timed out after ${Math.round(timeout / 1000)}s. Please check your internet connection and try again.`));
        }, timeout);
    });

    try {
        const fetchOptions = controller ? { ...options, signal: controller.signal } : options;
        const response = await Promise.race([fetch(url, fetchOptions), timeoutPromise]);
        console.log(`[API] Response ${response.status} in ${Date.now() - startedAt}ms: ${url}`);
        return response;
    } catch (err: any) {
        console.warn(`[API] Request error after ${Date.now() - startedAt}ms for ${url}:`, err?.message || err);
        throw err;
    } finally {
        if (timerId !== undefined) clearTimeout(timerId);
    }
};

const requestWithRetry = async <T = any>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    url: string,
    body?: any,
    config: any = {}
): Promise<{ data: T }> => {
    const query = method === 'GET' && config.params
        ? '?' + new URLSearchParams(config.params).toString()
        : '';
    const fullUrl = `${BASE_URL}${url}${query}`;
    const isPublicAuth = config.skipAuth || PUBLIC_AUTH_PATHS.includes(url);
    const timeout = typeof config.timeout === 'number' ? config.timeout : 25000;

    const buildOptions = async () => ({
        method,
        headers: await getHeaders(config.headers, !isPublicAuth),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    let response = await fetchWithTimeout(fullUrl, await buildOptions(), timeout);

    if (response.status === 401 && !isPublicAuth && authToken && authToken !== 'guest_token') {
        const freshToken = await refreshTokenIfNeeded();
        if (freshToken) {
            response = await fetchWithTimeout(fullUrl, await buildOptions(), timeout);
        }
    }

    return handleResponse(response, fullUrl) as Promise<{ data: T }>;
};

const api = {
    get: <T = any>(url: string, config: any = {}) =>
        requestWithRetry<T>('GET', url, undefined, config),
    post: <T = any>(url: string, body: any, config: any = {}) =>
        requestWithRetry<T>('POST', url, body, config),
    put: <T = any>(url: string, body: any, config: any = {}) =>
        requestWithRetry<T>('PUT', url, body, config),
    patch: <T = any>(url: string, body: any, config: any = {}) =>
        requestWithRetry<T>('PATCH', url, body, config),
};

export default api;
