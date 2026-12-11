-- O'qituvchi ko'rish sessiyasi faqat o'z guruhi bilan cheklanadi.
ALTER TABLE platform_sessions ADD COLUMN IF NOT EXISTS view_group text;
