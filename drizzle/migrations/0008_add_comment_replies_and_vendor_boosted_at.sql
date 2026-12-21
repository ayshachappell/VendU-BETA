ALTER TABLE public.post_comments
  ADD COLUMN IF NOT EXISTS parent_comment_id uuid REFERENCES public.post_comments(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS post_comments_parent_comment_id_idx
  ON public.post_comments (parent_comment_id)
  WHERE parent_comment_id IS NOT NULL;

ALTER TABLE public.vendors
  ADD COLUMN IF NOT EXISTS boosted_at timestamptz;