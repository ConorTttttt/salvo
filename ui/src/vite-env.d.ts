/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Conductor app websocket URL. Vite injects this at build time; when it is
   *  unset the client falls back to the URL the Holochain launcher provides. */
  readonly VITE_HC_APP_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
