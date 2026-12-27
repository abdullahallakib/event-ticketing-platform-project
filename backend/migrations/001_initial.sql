CREATE TABLE IF NOT EXISTS backend_schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS backend_users (
  id bigserial PRIMARY KEY,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('customer', 'organizer')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS backend_events (
  id bigserial PRIMARY KEY,
  organizer_id bigint NOT NULL REFERENCES backend_users(id) ON DELETE RESTRICT,
  name varchar(160) NOT NULL,
  starts_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  seat_revision bigint NOT NULL DEFAULT 0 CHECK (seat_revision >= 0)
);

CREATE TABLE IF NOT EXISTS backend_sections (
  id bigserial PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES backend_events(id) ON DELETE CASCADE,
  code varchar(24) NOT NULL,
  name varchar(80) NOT NULL,
  price_poisha integer NOT NULL CHECK (price_poisha >= 0),
  sort_order smallint NOT NULL DEFAULT 0,
  UNIQUE (event_id, code)
);

CREATE TABLE IF NOT EXISTS backend_seat_rows (
  id bigserial PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES backend_events(id) ON DELETE CASCADE,
  section_id bigint NOT NULL REFERENCES backend_sections(id) ON DELETE RESTRICT,
  label varchar(8) NOT NULL,
  seat_count smallint NOT NULL CHECK (seat_count > 0),
  sort_order smallint NOT NULL DEFAULT 0,
  UNIQUE (event_id, label),
  UNIQUE (event_id, id)
);

CREATE TABLE IF NOT EXISTS backend_seats (
  id bigserial PRIMARY KEY,
  row_id bigint NOT NULL REFERENCES backend_seat_rows(id) ON DELETE CASCADE,
  number smallint NOT NULL CHECK (number > 0),
  UNIQUE (row_id, number),
  UNIQUE (row_id, id)
);

CREATE TABLE IF NOT EXISTS backend_event_rules (
  event_id bigint PRIMARY KEY REFERENCES backend_events(id) ON DELETE CASCADE,
  max_booking_seats smallint NOT NULL DEFAULT 6 CHECK (max_booking_seats BETWEEN 1 AND 6),
  hold_minutes smallint NOT NULL DEFAULT 8 CHECK (hold_minutes > 0),
  fee_rate_bps smallint NOT NULL DEFAULT 250,
  fee_min_poisha integer NOT NULL DEFAULT 4000,
  fee_max_poisha integer NOT NULL DEFAULT 15000,
  vat_rate_bps smallint NOT NULL DEFAULT 500,
  hold_rate_per_minute smallint NOT NULL DEFAULT 10 CHECK (hold_rate_per_minute > 0)
);

CREATE TABLE IF NOT EXISTS backend_promotions (
  id bigserial PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES backend_events(id) ON DELETE CASCADE,
  code varchar(32) NOT NULL DEFAULT '',
  kind varchar(16) NOT NULL CHECK (kind IN ('early_bird', 'group', 'coupon')),
  rate_bps smallint NOT NULL DEFAULT 0,
  minimum_poisha integer NOT NULL DEFAULT 0,
  minimum_seats smallint NOT NULL DEFAULT 0,
  cap_poisha integer,
  starts_at timestamptz,
  ends_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS backend_coupon_code_unique
  ON backend_promotions(event_id, upper(code)) WHERE code <> '';

CREATE TABLE IF NOT EXISTS backend_promotion_sections (
  promotion_id bigint NOT NULL REFERENCES backend_promotions(id) ON DELETE CASCADE,
  section_id bigint NOT NULL REFERENCES backend_sections(id) ON DELETE CASCADE,
  PRIMARY KEY (promotion_id, section_id)
);

CREATE TABLE IF NOT EXISTS backend_bookings (
  id bigserial PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES backend_events(id) ON DELETE RESTRICT,
  customer_id bigint NOT NULL REFERENCES backend_users(id) ON DELETE RESTRICT,
  state varchar(24) NOT NULL DEFAULT 'awaiting_payment' CHECK (state IN
    ('awaiting_payment', 'paid', 'payment_failed', 'expired', 'refund_pending', 'refunded', 'amount_mismatch')),
  status_reason varchar(255) NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  idempotency_key varchar(128) NOT NULL,
  request_fingerprint char(64) NOT NULL,
  payment_ref varchar(80) NOT NULL UNIQUE,
  gross_poisha integer NOT NULL CHECK (gross_poisha >= 0),
  early_bird_poisha integer NOT NULL DEFAULT 0 CHECK (early_bird_poisha >= 0),
  discount_poisha integer NOT NULL DEFAULT 0 CHECK (discount_poisha >= 0),
  service_fee_poisha integer NOT NULL DEFAULT 0 CHECK (service_fee_poisha >= 0),
  vat_poisha integer NOT NULL DEFAULT 0 CHECK (vat_poisha >= 0),
  payable_bdt integer NOT NULL CHECK (payable_bdt >= 0),
  refunded_poisha integer NOT NULL DEFAULT 0 CHECK (refunded_poisha >= 0),
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS backend_booking_event_created_idx ON backend_bookings(event_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS backend_booking_report_idx ON backend_bookings(event_id, state, created_at);
CREATE INDEX IF NOT EXISTS backend_booking_customer_cursor_idx ON backend_bookings(customer_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS backend_users_email_prefix_idx ON backend_users(upper(email) text_pattern_ops);

CREATE OR REPLACE FUNCTION backend_validate_booking_transition() RETURNS trigger AS $$
DECLARE
  transition_allowed boolean := false;
BEGIN
  IF OLD.state = NEW.state THEN
    RETURN NEW;
  END IF;
  transition_allowed := CASE OLD.state
    WHEN 'awaiting_payment' THEN NEW.state IN ('expired','payment_failed','paid','amount_mismatch','refund_pending')
    WHEN 'expired' THEN NEW.state IN ('payment_failed','paid','amount_mismatch','refund_pending')
    WHEN 'payment_failed' THEN NEW.state IN ('paid','amount_mismatch','refund_pending')
    WHEN 'amount_mismatch' THEN NEW.state IN ('payment_failed','paid','refund_pending')
    WHEN 'paid' THEN NEW.state = 'refunded'
    WHEN 'refund_pending' THEN NEW.state = 'refunded'
    ELSE false
  END;
  IF NOT transition_allowed THEN
    RAISE EXCEPTION 'Invalid booking state transition: % -> %', OLD.state, NEW.state
      USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS backend_booking_state_transition_guard ON backend_bookings;
CREATE TRIGGER backend_booking_state_transition_guard BEFORE UPDATE OF state ON backend_bookings
  FOR EACH ROW EXECUTE FUNCTION backend_validate_booking_transition();

CREATE TABLE IF NOT EXISTS backend_booking_seats (
  id bigserial PRIMARY KEY,
  booking_id bigint NOT NULL REFERENCES backend_bookings(id) ON DELETE CASCADE,
  seat_id bigint NOT NULL REFERENCES backend_seats(id) ON DELETE RESTRICT,
  net_poisha integer NOT NULL CHECK (net_poisha >= 0),
  cancelled_at timestamptz,
  refund_poisha integer NOT NULL DEFAULT 0 CHECK (refund_poisha >= 0),
  UNIQUE (booking_id, seat_id)
);
CREATE INDEX IF NOT EXISTS backend_booking_seat_active_idx ON backend_booking_seats(booking_id, cancelled_at);

CREATE TABLE IF NOT EXISTS backend_seat_allocations (
  id bigserial PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES backend_events(id) ON DELETE CASCADE,
  seat_id bigint NOT NULL REFERENCES backend_seats(id) ON DELETE RESTRICT,
  booking_id bigint NOT NULL REFERENCES backend_bookings(id) ON DELETE CASCADE,
  status varchar(8) NOT NULL CHECK (status IN ('held', 'sold')),
  expires_at timestamptz NOT NULL,
  UNIQUE (event_id, seat_id)
);
CREATE INDEX IF NOT EXISTS backend_allocation_expiry_idx ON backend_seat_allocations(status, expires_at);

CREATE OR REPLACE FUNCTION backend_validate_seat_allocation() RETURNS trigger AS $$
DECLARE
  seat_event_id bigint;
  booking_event_id bigint;
BEGIN
  SELECT r.event_id INTO seat_event_id
    FROM backend_seats s JOIN backend_seat_rows r ON r.id=s.row_id
   WHERE s.id=NEW.seat_id;
  SELECT event_id INTO booking_event_id FROM backend_bookings WHERE id=NEW.booking_id;
  IF seat_event_id IS NULL OR seat_event_id <> NEW.event_id OR booking_event_id <> NEW.event_id THEN
    RAISE EXCEPTION 'Seat allocation event must match both its seat and booking'
      USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS backend_seat_allocation_event_guard ON backend_seat_allocations;
CREATE TRIGGER backend_seat_allocation_event_guard BEFORE INSERT OR UPDATE OF event_id,seat_id,booking_id
  ON backend_seat_allocations FOR EACH ROW EXECUTE FUNCTION backend_validate_seat_allocation();

CREATE TABLE IF NOT EXISTS backend_payment_webhook_events (
  id bigserial PRIMARY KEY,
  event_id varchar(120) NOT NULL,
  event_type varchar(40) NOT NULL,
  payment_ref varchar(80) NOT NULL DEFAULT '',
  raw_body bytea NOT NULL,
  received_at timestamptz NOT NULL,
  timestamp_header bigint NOT NULL,
  signature_valid boolean NOT NULL DEFAULT false,
  outcome varchar(48) NOT NULL DEFAULT 'received'
);
CREATE UNIQUE INDEX IF NOT EXISTS backend_webhook_valid_event_uidx
  ON backend_payment_webhook_events(event_id)
  WHERE signature_valid AND outcome <> 'stale_timestamp';

CREATE TABLE IF NOT EXISTS backend_fake_gateway_events (
  id bigserial PRIMARY KEY,
  booking_id bigint NOT NULL REFERENCES backend_bookings(id) ON DELETE CASCADE,
  event_id varchar(120) NOT NULL UNIQUE,
  raw_body bytea NOT NULL,
  deliver_at timestamptz NOT NULL,
  claimed_at timestamptz,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS backend_fake_gateway_pending_idx
  ON backend_fake_gateway_events(deliver_at,id) WHERE processed_at IS NULL;

CREATE TABLE IF NOT EXISTS backend_tickets (
  id bigserial PRIMARY KEY,
  booking_seat_id bigint NOT NULL UNIQUE REFERENCES backend_booking_seats(id) ON DELETE RESTRICT,
  ticket_code varchar(48) NOT NULL UNIQUE,
  created_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE TABLE IF NOT EXISTS backend_outbox_events (
  id bigserial PRIMARY KEY,
  topic varchar(48) NOT NULL,
  aggregate_id bigint NOT NULL,
  created_at timestamptz NOT NULL,
  processed_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  UNIQUE (topic, aggregate_id)
);
CREATE INDEX IF NOT EXISTS backend_outbox_pending_idx ON backend_outbox_events(topic, id) WHERE processed_at IS NULL;

CREATE TABLE IF NOT EXISTS backend_refunds (
  id bigserial PRIMARY KEY,
  booking_id bigint NOT NULL REFERENCES backend_bookings(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL,
  amount_poisha integer NOT NULL CHECK (amount_poisha >= 0),
  provider_ref varchar(100) NOT NULL DEFAULT '',
  status varchar(12) NOT NULL DEFAULT 'paid' CHECK (status IN ('pending', 'paid'))
);
CREATE INDEX IF NOT EXISTS backend_refund_status_created_idx ON backend_refunds(status, created_at);

CREATE OR REPLACE FUNCTION backend_validate_booking_transition() RETURNS trigger AS $$
BEGIN
  IF NEW.state = OLD.state THEN RETURN NEW; END IF;
  IF NOT (
    (OLD.state='awaiting_payment' AND NEW.state IN ('paid','payment_failed','expired','amount_mismatch','refund_pending')) OR
    (OLD.state='expired' AND NEW.state IN ('paid','payment_failed','amount_mismatch','refund_pending')) OR
    (OLD.state='payment_failed' AND NEW.state IN ('paid','amount_mismatch','refund_pending')) OR
    (OLD.state='amount_mismatch' AND NEW.state IN ('paid','payment_failed','refund_pending')) OR
    (OLD.state='paid' AND NEW.state='refunded') OR
    (OLD.state='refund_pending' AND NEW.state='refunded')
  ) THEN
    RAISE EXCEPTION 'Illegal booking state transition: % -> %', OLD.state, NEW.state
      USING ERRCODE='check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS backend_booking_transition_guard ON backend_bookings;
CREATE TRIGGER backend_booking_transition_guard BEFORE UPDATE OF state ON backend_bookings
  FOR EACH ROW EXECUTE FUNCTION backend_validate_booking_transition();
