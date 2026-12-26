import React, { useEffect, useRef, useState } from 'react';
import { Navigate, useSearchParams } from 'react-router';
import { ChevronDown, KeyRound, Smartphone, Fingerprint } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { IsmsLogo } from '../components/IsmsLogo';
import { useAuth } from '../contexts/AuthContext';
import api from '../lib/api';
import { startAuthentication, PasskeyCancelledError } from '../lib/webauthn';
import { Input } from '../components/ui/Input';
import { Button } from '../components/ui/Button';

// The display name is free text, and the admin form suggests a whole button text
// ("Log in with Authentik"). That must not be wrapped once more.
const isButtonText = (name: string) => /\b(log[ -]?in|sign[ -]?in|anmelden|einloggen|iniciar sesi[oó]n|acceder)\b/i.test(name);

export const Login: React.FC = () => {
  const { t } = useTranslation('auth');
  const { user, login, loginWithToken } = useAuth();
  const [params] = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [ssoEnabled, setSsoEnabled] = useState(false);
  const [ssoName, setSsoName] = useState('Single Sign-On');
  const [passkeySupported, setPasskeySupported] = useState(false);
  // With SSO the password form is folded away; without SSO it is always shown.
  const [passwordOpen, setPasswordOpen] = useState(false);
  const ssoLinkRef = useRef<HTMLAnchorElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);

  // TOTP 2FA
  const [totpPending, setTotpPending] = useState(false);
  const [tempToken, setTempToken] = useState('');
  const [totpCode, setTotpCode] = useState('');

  useEffect(() => {
    api.get('/auth/oidc/status').then(r => {
      // The answer arrives after the form is on screen. Whoever has started to
      // type, or was filled in by a password manager, keeps the open form.
      const inputs = Array.from(formRef.current?.querySelectorAll('input') ?? []);
      if (inputs.some(input => input.value)) setPasswordOpen(true);
      setSsoEnabled(r.data.ssoEnabled);
      if (r.data.name) setSsoName(r.data.name);
    }).catch(() => {});
    const ssoErr = params.get('error');
    if (ssoErr) setPasswordOpen(true);
    if (ssoErr === 'sso') setError(t('ssoError'));
    else if (ssoErr === 'sso_session') setError(t('ssoSessionError'));
    // Check browser passkey support
    if (window.PublicKeyCredential) {
      PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then(setPasskeySupported).catch(() => {});
    }
  }, [t]);

  // Folding the form takes the focus away from the e-mail field.
  useEffect(() => {
    if (ssoEnabled && !passwordOpen) ssoLinkRef.current?.focus();
  }, [ssoEnabled]);

  if (user) return <Navigate to="/" replace />;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const { data } = await api.post('/auth/login', { email, password });
      if (data.requires_totp) {
        setTempToken(data.temp_token);
        setTotpPending(true);
      } else {
        await login(email, password);
      }
    } catch {
      setError(t('invalidCredentials'));
    } finally {
      setLoading(false);
    }
  };

  const handleTotpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const { data } = await api.post('/auth/login/totp', { temp_token: tempToken, token: totpCode });
      loginWithToken(data.token);
    } catch (err: any) {
      setError(err.response?.data?.error || t('totp.invalidCode'));
    } finally {
      setLoading(false);
    }
  };

  const handlePasskeyLogin = async () => {
    setError('');
    setLoading(true);
    try {
      const optionsRes = await api.post('/auth/passkey/login-options', { email: email || undefined });
      const assertion = await startAuthentication(optionsRes.data);
      const verifyRes = await api.post('/auth/passkey/login-verify', assertion);
      loginWithToken(verifyRes.data.token);
    } catch (err: any) {
      if (err instanceof PasskeyCancelledError) {
        setError('');
      } else {
        setError(err.response?.data?.error || err.message || t('passkeyLoginFailed'));
      }
    } finally {
      setLoading(false);
    }
  };

  // With SSO above the buttons, so it is visible while the form is folded.
  const errorMessage = error && <p role="alert" className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 px-3 py-2 rounded-lg">{error}</p>;

  if (totpPending) {
    return (
      <div className="min-h-screen bg-linear-to-br from-slate-900 to-slate-700 flex items-center justify-center p-4">
        <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-gray-100 dark:border-slate-800 w-full max-w-md p-8">
          <div className="flex flex-col items-center mb-8">
            <div className="bg-blue-100 dark:bg-blue-900/30 p-3 rounded-full mb-4"><Smartphone className="text-blue-600 dark:text-blue-400" size={32} /></div>
            <h1 className="text-2xl font-bold text-gray-900 dark:text-white">{t('totp.title')}</h1>
            <p className="text-gray-500 dark:text-slate-400 text-sm mt-1 text-center">{t('totp.instruction')}</p>
          </div>
          <form onSubmit={handleTotpSubmit} className="space-y-4">
            <Input
              label={t('totp.label')}
              type="text"
              inputMode="numeric"
              pattern="[0-9]{6}"
              maxLength={6}
              value={totpCode}
              onChange={e => setTotpCode(e.target.value.replace(/\D/g, ''))}
              required
              autoFocus
              placeholder={t('totp.placeholder')}
            />
            {error && <p className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 px-3 py-2 rounded-lg">{error}</p>}
            <Button type="submit" className="w-full justify-center" disabled={loading || totpCode.length !== 6}>
              {loading ? t('totp.confirming') : t('totp.confirm')}
            </Button>
            <button type="button" onClick={() => { setTotpPending(false); setTotpCode(''); setError(''); }} className="w-full text-sm text-gray-500 dark:text-slate-400 hover:text-gray-700 dark:hover:text-slate-200 transition-colors">
              {t('totp.backToLogin')}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-linear-to-br from-slate-900 to-slate-700 flex flex-col items-center justify-center p-4 gap-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-gray-100 dark:border-slate-800 w-full max-w-md p-8">
        <div className="flex flex-col items-center mb-8">
          <IsmsLogo size={80} className="rounded-2xl shadow-xl shadow-blue-500/20 mb-4" />
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">OpenISMS</h1>
          <p className="text-gray-500 dark:text-slate-400 text-sm mt-1">{t('subtitle')}</p>
        </div>

        {ssoEnabled && errorMessage && <div className="mb-4">{errorMessage}</div>}

        {ssoEnabled && (
          <a
            ref={ssoLinkRef}
            href="/api/auth/oidc/login"
            className="flex items-center justify-center gap-3 w-full bg-blue-600 hover:bg-blue-700 text-white rounded-xl px-4 py-3 text-base font-semibold shadow-xs transition-colors mb-3 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-blue-400 dark:focus-visible:ring-offset-slate-900"
          >
            <KeyRound size={18} />
            {isButtonText(ssoName) ? ssoName : t('ssoLogin', { name: ssoName })}
          </a>
        )}

        {passkeySupported && (
          <button
            onClick={handlePasskeyLogin}
            disabled={loading}
            className="flex items-center justify-center gap-3 w-full border border-gray-500 dark:border-slate-500 rounded-xl px-4 py-2.5 text-sm font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-800 transition-colors mb-2"
          >
            <Fingerprint size={18} className="text-green-600 dark:text-green-400" />
            {t('passkeyLogin')}
          </button>
        )}

        {!ssoEnabled && passkeySupported && (
          <div className="flex items-center gap-3 my-4">
            <div className="flex-1 h-px bg-gray-200 dark:bg-slate-700" />
            <span className="text-xs text-gray-500 dark:text-slate-400">{t('orWithPassword')}</span>
            <div className="flex-1 h-px bg-gray-200 dark:bg-slate-700" />
          </div>
        )}

        {ssoEnabled && (
          <button
            type="button"
            aria-expanded={passwordOpen}
            aria-controls="password-login"
            onClick={() => {
              setPasswordOpen(!passwordOpen);
              if (!passwordOpen) requestAnimationFrame(() => emailRef.current?.focus());
            }}
            className="flex items-center justify-center gap-1.5 w-full mt-2 py-2 rounded-lg text-sm font-medium text-gray-600 dark:text-slate-300 hover:text-gray-900 dark:hover:text-white hover:bg-gray-50 dark:hover:bg-slate-800 transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-blue-500 dark:focus-visible:ring-blue-400"
          >
            {t('passwordLogin')}
            <ChevronDown size={16} aria-hidden="true" className={`transition-transform ${passwordOpen ? 'rotate-180' : ''}`} />
          </button>
        )}

        {/* Folded, not removed: the fields stay in the page for password managers. */}
        <form id="password-login" ref={formRef} onSubmit={handleSubmit} hidden={ssoEnabled && !passwordOpen} className={`space-y-4 ${ssoEnabled ? 'mt-4' : ''}`}>
          <Input ref={emailRef} label={t('email')} type="email" name="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} required autoFocus />
          <Input label={t('password')} type="password" name="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required />
          {!ssoEnabled && errorMessage}
          <Button type="submit" className="w-full justify-center" disabled={loading}>
            {loading ? t('loggingIn') : t('login')}
          </Button>
        </form>
      </div>
      <p className="text-xs text-slate-400 dark:text-slate-400 font-mono">
        {t('copyright')}
      </p>
    </div>
  );
};
