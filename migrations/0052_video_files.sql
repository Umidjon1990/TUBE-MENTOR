-- O'qituvchi yozgan tayyor video dars (mp4): fayl sinfxona saqlash joyida, bu yerda faqat ma'lumoti.
CREATE TABLE IF NOT EXISTS cls_video_files (
 source_key text PRIMARY KEY,
 storage_key text NOT NULL,
 mime text NOT NULL DEFAULT 'video/mp4',
 size bigint NOT NULL,
 sha text NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT now()
);
