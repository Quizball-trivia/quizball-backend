-- Rollback for 20261127120000_avatar_kit_products.sql: takes the kit items off
-- sale. Rows stay (inventory references them); owned items keep working.
UPDATE public.store_products
SET is_active = false
WHERE type = 'avatar'
  AND slug IN (
  'avatar_shorts_red',
  'avatar_shorts_royal',
  'avatar_shorts_green',
  'avatar_shorts_sky',
  'avatar_shorts_claret',
  'avatar_socks_red',
  'avatar_socks_blue',
  'avatar_socks_yellow',
  'avatar_socks_green',
  'avatar_socks_hoops_red',
  'avatar_boots_black_gold',
  'avatar_boots_white',
  'avatar_boots_red',
  'avatar_boots_neon',
  'avatar_boots_orange',
  'avatar_boots_pink',
  'avatar_boots_third_star_70',
  'avatar_boots_century_goal_86',
  'avatar_boots_phenomenon_98',
  'avatar_boots_champagne_02',
  'avatar_boots_unbeaten_red_04',
  'avatar_boots_white_magic_05',
  'avatar_boots_golden_samba',
  'avatar_boots_golden_farewell_06',
  'avatar_boots_madrid_debut_09',
  'avatar_boots_teal_pride_18',
  'avatar_boots_mint_record_18',
  'avatar_boots_golden_night_22',
  'avatar_boots_copper_hat_trick_22',
  'avatar_boots_coral_dream_22',
  'avatar_boots_treble_volt_23',
  'avatar_boots_golden_year_24',
  'avatar_boots_teen_pink_24',
  'avatar_boots_kite_flyer_25'
);
