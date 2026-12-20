-- Up Migration

CREATE TABLE IF NOT EXISTS gmail_connections (
    user_id UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    google_email TEXT NOT NULL,
    access_token_enc TEXT NOT NULL,
    refresh_token_enc TEXT,
    token_expires_at TIMESTAMPTZ,
    scope TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Down Migration

DROP TABLE IF EXISTS gmail_connections;