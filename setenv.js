process.env.GITHUB_TOKEN = process.env.GITHUB_TOKEN || process.env.GITHUB_PERSONAL_ACCESS_TOKEN || ''
process.env.GITHUB_USERNAME = process.env.GITHUB_USERNAME || 'bera-tech-ai'
process.env.OWNER_NUMBER = process.env.OWNER_NUMBER || '254116763755'
process.env.PTERODACTYL_URL = process.env.PTERODACTYL_URL || 'https://lordeagle.tech'
process.env.PTERODACTYL_KEY = process.env.PTERODACTYL_KEY || ''
process.env.PTERODACTYL_APP_KEY = process.env.PTERODACTYL_APP_KEY || ''
process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || ''
process.env.BERAHOST_API_URL = process.env.BERAHOST_API_URL || 'https://berahost-cywge4uc.manus.space'
process.env.BERAHOST_API_KEY = process.env.BERAHOST_API_KEY || process.env.BH_API_KEY || 'bh_ab73444632e249a425a7f0033621c7ae0fb779ae8319694a'
process.env.SKY_HOSTING_API_KEY = process.env.SKY_HOSTING_API_KEY || ''
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://neondb_owner:npg_Pze3DEpQXL0j@ep-delicate-fire-bdej3rw6-pooler.c-8.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require'
process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || '5'

// WhatsApp session: plain files in ./session inside this bot's own folder.
// No database auth, no session lease, no tenant session ID. Multi-bot on one
// VPS = one folder per bot, each with its own ./session. Explicit
// BERA_SESSION_DIR still supported for persistent volumes.
process.env.BERA_SESSION_DIR = process.env.BERA_SESSION_DIR || './session'
