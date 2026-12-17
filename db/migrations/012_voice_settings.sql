-- Migration 012 — configurações de voz por conta (2026-12-17, app 1.7).
--
-- O microfone da live de webcam: qual dispositivo, se a supressão de
-- ruído está ligada e o volume de captação. Fica na CONTA (pedido do
-- usuário) pra valer no app e no site, em qualquer máquina.
--
-- Um jsonb só, e não três colunas no `SETTINGS_COLUMNS`, de propósito:
-- aquelas saem no `publicUser`, que vai pra TODO MUNDO (GET /users), e o
-- nome do microfone de alguém não é da conta de ninguém. Isto sai só no
-- `privateUser`.
--
-- O dispositivo é guardado pelo NOME (o id do Chromium muda de máquina
-- pra máquina). Se a máquina não tem aquele microfone, o cliente cai no
-- padrão do sistema. Nulo = nunca mexeu = os padrões (sistema, ruído
-- ligado, 50%), que o cliente preenche.

ALTER TABLE users
  ADD COLUMN voice_settings jsonb;
