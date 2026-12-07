-- Migration 031: Persist explicit paper_style on love_doodles so history, home cards,
-- co-op continuation, and partner devices stay 100% synchronized across paper styles.

ALTER TABLE love_doodles
    ADD COLUMN IF NOT EXISTS paper_style VARCHAR(32) NOT NULL DEFAULT 'caroGrid';

UPDATE love_doodles
SET paper_style = COALESCE(
    NULLIF(strokes_data->(jsonb_array_length(strokes_data) - 1)->>'paperStyle', ''),
    NULLIF(strokes_data->(jsonb_array_length(strokes_data) - 1)->>'paper_style', ''),
    'caroGrid'
)
WHERE paper_style = 'caroGrid'
  AND jsonb_typeof(strokes_data) = 'array'
  AND jsonb_array_length(strokes_data) > 0;
