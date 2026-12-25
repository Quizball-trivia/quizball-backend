export type PlayerEventName =
  | 'account_created'
  | 'first_game_completed'
  | 'game_finished'
  | 'streak_extended'
  | 'streak_at_risk'
  | 'streak_freeze_used'
  | 'streak_lost'
  | 'streak_repaired'
  | 'friend_request_received'
  | 'friend_added'
  | 'purchase_completed'
  | 'rank_promoted'
  | 'rank_demoted';

export interface PlayerEvent {
  /** What happened, said uniquely: the same key is the same event, however often it is collected. */
  key: string;
  userId: string;
  event: PlayerEventName;
  occurredAt: Date;
  props: Record<string, string | number | boolean>;
}
