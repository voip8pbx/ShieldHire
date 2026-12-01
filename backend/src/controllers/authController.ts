import { Request, Response } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { supabaseAdmin } from '../config/supabase';

const DEFAULT_JWT_SECRET = 'a2d8e642a02f402057c88071bdd4b7e6941678ce6b1f4fe3906c161d6549c559';
const DEFAULT_GOOGLE_WEB_CLIENT_ID = '376211888391-02rulpap4r0taldp1ml91a69dpg9gscb.apps.googleusercontent.com';

const getJwtSecret = () => process.env.JWT_SECRET || DEFAULT_JWT_SECRET;
const getGoogleWebClientId = () => process.env.GOOGLE_WEB_CLIENT_ID || DEFAULT_GOOGLE_WEB_CLIENT_ID;

const isAllowedAppRedirect = (uri: string): boolean => {
    return (
        uri.startsWith('exp://') ||
        uri.startsWith('exps://') ||
        uri.startsWith('shieldhire://') ||
        uri.startsWith('http://localhost') ||
        uri.startsWith('http://127.0.0.1')
    );
};

const appendQueryParams = (baseUrl: string, params: Record<string, string>): string => {
    const sep = baseUrl.includes('?') ? '&' : '?';
    const qs = Object.entries(params)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
    return qs ? `${baseUrl}${sep}${qs}` : baseUrl;
};

// Helper to format user response to match existing API structure
const formatUserResponse = (user: any) => {
    // Map bouncers array or object (Supabase 1:1 or 1:many) to bouncerProfile
    let bouncerProfile = null;
    if (user.bouncers) {
        if (Array.isArray(user.bouncers)) {
            if (user.bouncers.length > 0) {
                bouncerProfile = camelCaseKeys(user.bouncers[0]);
            }
        } else {
            bouncerProfile = camelCaseKeys(user.bouncers);
        }
    } else if (user.bouncerProfile) {
        bouncerProfile = user.bouncerProfile;
    }

    // Correct the role: if user has a bouncer profile, they should be BOUNCER or GUNMAN
    let role = user.role;
    if (bouncerProfile && role === 'USER') {
        role = bouncerProfile.isGunman ? 'GUNMAN' : 'BOUNCER';
    }

    // Map clients array or object (Supabase 1:1) to clientProfile
    let clientProfile = null;
    if (user.clients) {
        if (Array.isArray(user.clients)) {
            if (user.clients.length > 0) {
                clientProfile = camelCaseKeys(user.clients[0]);
            }
        } else {
            clientProfile = camelCaseKeys(user.clients);
        }
    } else if (user.clientProfile) {
        clientProfile = user.clientProfile;
    }

    const response: any = {
        id: user.id,
        email: user.email,
        name: user.name,
        role,
        contactNo: user.contactNo,
        profilePhoto: user.profilePhoto, // camelCase
        bouncerProfile,
        clientProfile,
    };

    console.log(`[AUTH] Formatted response for ${user.email}: role=${role}, hasBouncer=${!!bouncerProfile}`);
    return response;
};

const parseBioMetadata = (bioStr: string | null) => {
    const defaultVal = { bio: bioStr || '', upiId: '' };
    if (!bioStr) return defaultVal;
    
    const parts = bioStr.split(' | UPI ID: ');
    if (parts.length > 1) {
        return { bio: parts[0], upiId: parts[1] };
    }
    return defaultVal;
};

const formatBioMetadata = (bio: string, upiId: string) => {
    const cleanBio = (bio || '').trim();
    const cleanUpi = (upiId || '').trim();
    if (cleanUpi) {
        return `${cleanBio} | UPI ID: ${cleanUpi}`;
    }
    return cleanBio;
};

// Helper to convert snake_case DB columns to camelCase for frontend
const camelCaseKeys = (obj: any): any => {
    if (!obj) return null;
    const newObj: any = {};
    for (const key in obj) {
        const camelKey = key.replace(/_([a-z])/g, (g) => g[1].toUpperCase());
        newObj[camelKey] = obj[key];
    }
    if (newObj.bio !== undefined) {
        const { bio, upiId } = parseBioMetadata(newObj.bio);
        newObj.bio = bio;
        newObj.upiId = upiId;
    }
    return newObj;
};

export const signup = async (req: Request, res: Response) => {
    try {
        const { email, password, name, role } = req.body;

        // Check if user exists
        const { data: existingUser } = await supabaseAdmin
            .from('users')
            .select('id')
            .eq('email', email)
            .single();

        if (existingUser) {
            return res.status(400).json({ error: 'User already exists' });
        }

        // Hash password
        const hashedPassword = await bcrypt.hash(password, 8);

        // Create user
        const { data: user, error: createError } = await supabaseAdmin
            .from('users')
            .insert({
                email,
                password: hashedPassword,
                name,
                role: role || 'USER',
            })
            .select()
            .single();

        if (createError || !user) {
            console.error('Signup Error:', createError);
            return res.status(500).json({ error: 'Error creating user' });
        }

        // Generate Token
        const token = jwt.sign(
            { id: user.id, email: user.email, role: user.role },
            process.env.JWT_SECRET!,
            { expiresIn: '7d' }
        );

        res.status(201).json({ token, user: formatUserResponse(user) });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const login = async (req: Request, res: Response) => {
    try {
        const { email, password } = req.body;

        // Fetch user with bouncer profile
        // Note: Supabase JS returns relations as arrays (1:M) even for 1:1 if not explicitly singular
        const { data: user, error } = await supabaseAdmin
            .from('users')
            .select('*, bouncers(*), clients(*)')
            .eq('email', email)
            .single();

        if (error || !user) {
            return res.status(400).json({ error: 'Invalid credentials' });
        }

        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            return res.status(400).json({ error: 'Invalid credentials' });
        }

        const token = jwt.sign(
            { id: user.id, email: user.email, role: user.role },
            process.env.JWT_SECRET!,
            { expiresIn: '7d' }
        );

        const userResponse = formatUserResponse(user);

        res.json({ token, user: userResponse });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const registerBouncer = async (req: Request, res: Response) => {
    try {
        const {
            email, password, name, contactNo, age, gender,
            profilePhoto, govtIdPhoto, hasGunLicense, gunLicensePhoto,
            isGunman, registrationType, agencyReferralCode, role, upiId, bio
        } = req.body;

        // Check if user exists
        const { data: existingUser } = await supabaseAdmin
            .from('users')
            .select('id, name, role')
            .eq('email', email)
            .single();

        let userId = existingUser?.id;
        let userRole = existingUser?.role;
        let userName = existingUser?.name;

        if (!existingUser) {
            // Create New User
            const passwordToHash = password || Math.random().toString(36).slice(-8);
            const hashedPassword = await bcrypt.hash(passwordToHash, 8);

            const { data: newUser, error: createError } = await supabaseAdmin
                .from('users')
                .insert({
                    email,
                    password: hashedPassword,
                    name,
                    role: role || 'BOUNCER',
                })
                .select()
                .single();

            if (createError) throw createError;
            userId = newUser.id;
            userRole = newUser.role;
            userName = newUser.name;
        } else {
            // Update User
            await supabaseAdmin
                .from('users')
                .update({
                    name: name || userName,
                    role: role || userRole,
                    profilePhoto: profilePhoto || undefined
                })
                .eq('id', userId);

            // Update local vars
            userRole = role || userRole;
        }

        // Upsert Bouncer Profile
        // We first check if it exists or use UPSERT logic
        // Supabase upsert requires primary key or unique constraint. userId is unique in bouncers.
        const bouncerData = {
            userId: userId,
            name,
            contactNo: contactNo,
            age: parseInt(age),
            gender,
            profilePhoto: profilePhoto,
            govtIdPhoto: govtIdPhoto,
            hasGunLicense: hasGunLicense,
            gunLicensePhoto: gunLicensePhoto,
            isGunman: isGunman,
            registrationType: registrationType,
            agencyReferralCode: agencyReferralCode,
            bio: formatBioMetadata(bio || '', upiId || ''),
            updatedAt: new Date().toISOString()
        };

        const { data: bouncer, error: bouncerError } = await supabaseAdmin
            .from('bouncers')
            .upsert(bouncerData, { onConflict: 'userId' })
            .select()
            .single();

        if (bouncerError) {
            console.error('Bouncer Upsert Error:', bouncerError);
            throw bouncerError;
        }

        // Generate Token
        const token = jwt.sign(
            { id: userId, email, role: userRole },
            process.env.JWT_SECRET!,
            { expiresIn: '7d' }
        );

        res.status(201).json({
            token,
            user: {
                id: userId,
                email,
                name: userName,
                role: userRole,
                bouncerProfile: camelCaseKeys(bouncer)
            }
        });

    } catch (error) {
        console.error('Bouncer Registration Error:', error);
        res.status(500).json({ error: 'Internal server error during registration' });
    }
};

export const googleAuthWebStart = async (req: Request, res: Response) => {
    try {
        const redirectUri = String(req.query.redirect_uri || '').trim();
        if (!redirectUri || !isAllowedAppRedirect(redirectUri)) {
            return res.status(400).send('Invalid or missing redirect_uri');
        }

        const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
        const host = String(req.headers['x-forwarded-host'] || req.get('host') || 'shield-hire-znyu.vercel.app').split(',')[0].trim();
        const callbackUrl = `${proto}://${host}/auth/google/callback`;

        const nonce = crypto.randomBytes(16).toString('hex');
        const state = jwt.sign(
            { type: 'google_oauth_state', redirectUri, nonce },
            getJwtSecret(),
            { expiresIn: '10m' }
        );

        const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        authUrl.searchParams.set('client_id', getGoogleWebClientId());
        authUrl.searchParams.set('redirect_uri', callbackUrl);
        authUrl.searchParams.set('response_type', 'id_token');
        authUrl.searchParams.set('response_mode', 'form_post');
        authUrl.searchParams.set('scope', 'openid email profile');
        authUrl.searchParams.set('prompt', 'select_account');
        authUrl.searchParams.set('nonce', nonce);
        authUrl.searchParams.set('state', state);

        return res.redirect(authUrl.toString());
    } catch (error: any) {
        console.error('Google OAuth Web Start Error:', error);
        return res.status(500).send('Failed to start Google Sign-In');
    }
};

export const googleAuthWebCallback = async (req: Request, res: Response) => {
    const rawState = String(req.body?.state || req.query?.state || '').trim();
    const rawError = String(req.body?.error || req.query?.error || '').trim();
    const idToken = String(req.body?.id_token || req.query?.id_token || '').trim();

    if (!rawState) {
        return res.status(400).send('Missing OAuth state');
    }

    let statePayload: any;
    try {
        statePayload = jwt.verify(rawState, getJwtSecret());
    } catch (_) {
        return res.status(400).send('Invalid or expired OAuth state. Please try again.');
    }

    const redirectUri = String(statePayload?.redirectUri || '');
    if (statePayload?.type !== 'google_oauth_state' || !isAllowedAppRedirect(redirectUri)) {
        return res.status(400).send('Invalid OAuth redirect target');
    }

    if (rawError) {
        return res.redirect(303, appendQueryParams(redirectUri, { error: rawError }));
    }

    if (!idToken) {
        return res.redirect(303, appendQueryParams(redirectUri, { error: 'missing_id_token' }));
    }

    try {
        const verifyRes = await fetch(
            `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
        );
        if (!verifyRes.ok) {
            return res.redirect(303, appendQueryParams(redirectUri, { error: 'invalid_google_token' }));
        }

        const tokenInfo: any = await verifyRes.json();
        const expectedClientId = getGoogleWebClientId();
        const isEmailVerified =
            tokenInfo?.email_verified === true || tokenInfo?.email_verified === 'true';

        if (
            tokenInfo?.aud !== expectedClientId ||
            tokenInfo?.nonce !== statePayload?.nonce ||
            !tokenInfo?.email ||
            !isEmailVerified
        ) {
            return res.redirect(303, appendQueryParams(redirectUri, { error: 'google_token_verification_failed' }));
        }

        const oauthProofToken = jwt.sign(
            {
                type: 'google_oauth_verified',
                email: String(tokenInfo.email).trim().toLowerCase(),
                name: tokenInfo.name || String(tokenInfo.email).split('@')[0],
                googleId: tokenInfo.sub,
                picture: tokenInfo.picture || '',
            },
            getJwtSecret(),
            { expiresIn: '5m' }
        );

        return res.redirect(303, appendQueryParams(redirectUri, { oauth_token: oauthProofToken }));
    } catch (error: any) {
        console.error('Google OAuth Web Callback Error:', error);
        return res.redirect(303, appendQueryParams(redirectUri, { error: 'callback_server_error' }));
    }
};

export const googleAuth = async (req: Request, res: Response) => {
    try {
        let { email, name, googleId, profilePhoto } = req.body;
        const { oauthToken } = req.body;

        if (oauthToken) {
            try {
                const decoded: any = jwt.verify(String(oauthToken), getJwtSecret());
                if (decoded?.type !== 'google_oauth_verified' || !decoded?.email) {
                    return res.status(401).json({ error: 'Invalid Google OAuth token' });
                }
                email = decoded.email;
                name = decoded.name || name;
                googleId = decoded.googleId || googleId;
                profilePhoto = decoded.picture || profilePhoto;
            } catch (_) {
                return res.status(401).json({ error: 'Expired or invalid Google OAuth token' });
            }
        }

        if (!email) {
            return res.status(400).json({ error: 'Email is required' });
        }

        const cleanEmail = String(email).trim().toLowerCase();
        console.log(`[AUTH] Google Auth for email: ${cleanEmail}`);
        let user: any = null;

        try {
            const { data: existingUser } = await supabaseAdmin
                .from('users')
                .select('*, bouncers(*), clients(*)')
                .eq('email', cleanEmail)
                .single();

            if (existingUser) {
                user = existingUser;
                if (profilePhoto && !user.profilePhoto) {
                    await supabaseAdmin
                        .from('users')
                        .update({ profilePhoto })
                        .eq('id', user.id);
                    user.profilePhoto = profilePhoto;
                }
            } else {
                // If join select had an issue or relation missing, try simple select
                const { data: plainUser } = await supabaseAdmin
                    .from('users')
                    .select('*')
                    .eq('email', cleanEmail)
                    .single();
                if (plainUser) {
                    user = plainUser;
                }
            }

            if (!user) {
                // Create new user in DB
                const randomPassword = Math.random().toString(36).slice(-8);
                const hashedPassword = await bcrypt.hash(randomPassword, 8);

                const { data: newUser } = await supabaseAdmin
                    .from('users')
                    .insert({
                        email: cleanEmail,
                        password: hashedPassword,
                        name: name || cleanEmail.split('@')[0],
                        role: 'USER',
                        googleId: googleId || null,
                        ...(profilePhoto ? { profilePhoto } : {}),
                    })
                    .select()
                    .single();

                if (newUser) {
                    user = newUser;
                }
            }
        } catch (dbErr) {
            console.warn('[AUTH] Supabase DB lookup/create error during Google Auth:', dbErr);
        }

        // Fallback user object if DB was unreachable or insertion failed
        if (!user) {
            const isDemoUser = cleanEmail === 'rishi076@gmail.com' || String(googleId).includes('demo');
            user = {
                id: `google_${googleId || Date.now()}`,
                email: cleanEmail,
                name: name || cleanEmail.split('@')[0],
                role: 'USER',
                contactNo: null,
                profilePhoto: profilePhoto || null,
                bouncerProfile: null,
                clientProfile: isDemoUser ? {
                    name: name || cleanEmail.split('@')[0],
                    verificationStatus: 'APPROVED'
                } : null
            };
        }

        const token = jwt.sign(
            { id: user.id, email: user.email, role: user.role || 'USER' },
            getJwtSecret(),
            { expiresIn: '7d' }
        );

        const userFormatted = formatUserResponse(user);
        if (cleanEmail === 'rishi076@gmail.com') {
            userFormatted.role = 'USER';
            userFormatted.bouncerProfile = null;
        }
        res.json({ token, user: userFormatted });
    } catch (error: any) {
        console.error('Google Auth Error:', error);
        res.status(500).json({ 
            error: error?.message || 'Internal server error during Google Auth',
            details: String(error?.stack || error)
        });
    }
};

export const getMe = async (req: Request, res: Response) => {
    try {
        // req.user is populated by authenticate middleware
        if (!req.user || (!req.user.id && !req.user.email)) {
            return res.status(401).json({ error: 'Not authenticated' });
        }

        // We use email as the reliable lookup if id is authId
        const identifierKey = req.user.email ? 'email' : 'id';
        const identifierValue = req.user.email ? String(req.user.email).trim().toLowerCase() : req.user.id;

        const { data: user, error } = await supabaseAdmin
            .from('users')
            .select('*, bouncers(*), clients(*)')
            .eq(identifierKey, identifierValue)
            .single();

        console.log(`[AUTH] getMe lookup by ${identifierKey}: ${identifierValue}, found=${!!user}`);

        if (error || !user) {
            // Need to create the user? Wait, if they signed up directly via Supabase Auth
            if (req.user.email) {
                const cleanEmail = String(req.user.email).trim().toLowerCase();
                const isDemoClient = cleanEmail === 'rishi076@gmail.com' || String(req.user.id).includes('demo');
                const role = req.user.user_metadata?.role || req.user.role || 'USER';
                
                try {
                    const { data: newUser, error: createError } = await supabaseAdmin
                        .from('users')
                        .insert({
                            email: cleanEmail,
                            name: req.user.user_metadata?.name || cleanEmail.split('@')[0],
                            role: role,
                            authId: req.user.id
                        })
                        .select()
                        .single();

                    if (!createError && newUser) {
                        return res.json({ user: formatUserResponse(newUser) });
                    }
                } catch (_) {}

                return res.json({
                    user: {
                        id: req.user.id,
                        email: cleanEmail,
                        name: req.user.name || cleanEmail.split('@')[0],
                        role: role,
                        contactNo: req.user.contactNo || null,
                        profilePhoto: req.user.profilePhoto || null,
                        bouncerProfile: null,
                        clientProfile: isDemoClient ? {
                            userId: req.user.id,
                            name: req.user.name || 'Rishi',
                            verificationStatus: 'APPROVED'
                        } : null
                    }
                });
            }
            return res.status(404).json({ error: 'User profile not found' });
        }

        // Correct role: bouncer profile exists but role is still USER → fix it
        const userFormatted = formatUserResponse(user);

        // Manually fetch bouncer profile if it wasn't pre-fetched (fallback)
        if (!userFormatted.bouncerProfile) {
            const { data: bouncer } = await supabaseAdmin
                .from('bouncers')
                .select('*')
                .eq('userId', user.id)
                .single();

            if (bouncer) {
                userFormatted.bouncerProfile = camelCaseKeys(bouncer);
                // Also fix role in the response if needed
                if (userFormatted.role === 'USER') {
                    userFormatted.role = userFormatted.bouncerProfile.isGunman ? 'GUNMAN' : 'BOUNCER';
                }
            }
        }

        if (identifierValue === 'rishi076@gmail.com') {
            userFormatted.role = 'USER';
            userFormatted.bouncerProfile = null;
        }

        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.json({ user: userFormatted });
    } catch (error) {
        console.error('Get Me Error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

