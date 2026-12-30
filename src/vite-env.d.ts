// eslint-disable-next-line spaced-comment
/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly BASE_URL: string
  readonly VITE_SENTRY_DSN?: string
  /** Picks Arkade's hosted operator on `bitcoin`, `mutinynet` or `signet`; VITE_OPERATOR_URL overrides it. */
  readonly VITE_NETWORK?: string
  readonly VITE_OPERATOR_URL?: string
  /** @deprecated Use VITE_OPERATOR_URL. */
  readonly VITE_ARK_SERVER?: string
  readonly VITE_DEV_MNEMONIC?: string
  readonly VITE_DEV_NSEC?: string
  readonly VITE_DEV_RESET_WALLET_ON_BOOT?: string
  readonly VITE_DEV_AUTO_INIT?: string
  readonly VITE_EXECUTOR_ENABLED?: string
  readonly VITE_EXECUTOR_URL?: string
  readonly VITE_EXECUTOR_RENEWAL_WINDOW?: string
  readonly VITE_EMULATOR_PUBKEY?: string
  readonly VITE_SOLVER_REGISTRY_URL?: string
  readonly VITE_LNURL_SERVER?: string
  readonly VITE_LNURL_DOMAIN?: string
  // Add other env variables as needed
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

interface Navigator {
  standalone?: boolean
}
