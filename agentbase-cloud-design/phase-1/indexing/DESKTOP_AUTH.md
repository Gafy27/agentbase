# Desktop sign-in, edge JWT verification, keychain

Read on 2026-12-15.

| Fact | Summary | Source |
|------|---------|--------|
| PKCE code | After sign-in, Supabase redirects with a `code` that is exchanged once with `exchangeCodeForSession`. "The code has a validity of 5 minutes and can only be exchanged … once." | [Supabase: PKCE flow](https://supabase.com/docs/guides/auth/sessions/pkce-flow) |
| JWKS | Each project serves `/auth/v1/.well-known/jwks.json` with its asymmetric signing keys. It returns **no keys unless asymmetric JWT signing keys are enabled.** | [Supabase: JWTs](https://supabase.com/docs/guides/auth/jwts) |
| Deep links | The Tauri deep-link plugin supports Windows, Linux and macOS. On macOS the scheme must be registered in config, because runtime registration is not supported. | [Tauri: Deep Linking](https://v2.tauri.app/plugin/deep-linking/) |
| Keychain | The Rust `keyring` crate stores secrets on macOS, Windows and *nix through the platform store. | [docs.rs: keyring](https://docs.rs/keyring/latest/keyring/) |
