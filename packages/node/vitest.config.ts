import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'jsdom',
    globals: true,
    // Node 24+ installs an experimental Web Storage accessor on globalThis
    // (a lazy getter that is undefined without --localstorage-file). Vitest's
    // jsdom environment skips globals the process already defines, so Node's
    // accessor shadows jsdom's localStorage/sessionStorage and every test
    // touching them fails with "Cannot read properties of undefined". Opting
    // this process out of Node's Web Storage hands both globals back to jsdom.
    execArgv: ['--no-webstorage'],
  },
})
