import { defineStore } from 'pinia'
import type { Session } from '@supabase/supabase-js'
import { authReady, getCurrentSession, login, logout, onAuthChange } from '../lib/auth/authService'

export const useAuthStore = defineStore('auth', {
  state: () => ({
    session: null as Session | null,
    ready: false,
  }),
  getters: {
    isLoggedIn: (state) => !!state.session,
    userEmail: (state) => state.session?.user.email ?? null,
  },
  actions: {
    /** Call once on app start (see App.vue) — wires up to auth events. */
    listen() {
      this.session = getCurrentSession()
      onAuthChange((session) => {
        this.session = session
      })
      void authReady.then(() => {
        this.ready = true
        this.session = getCurrentSession()
      })
    },
    async login(email: string, password: string) {
      await login(email, password)
    },
    async logout() {
      await logout()
      this.session = null
    },
  },
})
