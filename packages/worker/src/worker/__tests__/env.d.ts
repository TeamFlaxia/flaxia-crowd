/// <reference types="@cloudflare/vitest-plugin/types" />

declare namespace Cloudflare {
  interface Env {
    COORDINATOR: DurableObjectNamespace;
  }
}
