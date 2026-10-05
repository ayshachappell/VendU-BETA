-- Comment replies: threaded replies on post comments.
ALTER TABLE public.post_comments ADD COLUMN IF NOT EXISTS parent_comment_id uuid REFERENCES public.post_comments(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS post_comments_parent_idx ON public.post_comments(parent_comment_id);

-- 72-hour boost expiry: when a VendU boosts, boosted_at records when.
ALTER TABLE public.vendors ADD COLUMN IF NOT EXISTS boosted_at timestamptz;
