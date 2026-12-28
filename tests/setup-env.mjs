// SQL timestamp fixtures and the application clock must use the same zone.
// Runtime display still follows each learner's configured timezone.
process.env.TZ = 'UTC';
// Jarima ballari: testlarda sinov haftasi yo'q (alohida testda yoqiladi).
process.env.CLASS_PENALTY_GRACE_UNTIL = '0';

// Yanvar to'lovi imtiyozi (5-yanvargacha) testlarda o'chiq.
process.env.CLASS_PAY_FLOOR = '0';
