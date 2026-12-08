import { createClient } from '@supabase/supabase-js'

const configuredUrl = import.meta.env.VITE_SUPABASE_URL?.trim()
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim()

if (!configuredUrl || !supabaseKey) {
  throw new Error('Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in frontend/.env.')
}

const supabaseUrl = configuredUrl
  .replace(/\/(?:rest\/v1|storage\/v1)\/?$/i, '')
  .replace(/\/+$/, '')

export const supabase = createClient(supabaseUrl, supabaseKey)