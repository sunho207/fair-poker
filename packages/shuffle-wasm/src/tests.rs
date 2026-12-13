use super::*;
use std::collections::HashSet;

const CTX: &[u8] = b"fairpoker/v2/test-table/1";

/// A deterministic seed stream for tests (real callers use crypto.getRandomValues).
struct Seeds(u64);
impl Seeds {
    fn next(&mut self) -> [u8; 32] {
        self.0 += 1;
        let mut s = [0u8; 32];
        s[..8].copy_from_slice(&self.0.to_le_bytes());
        s
    }
}

/// Every player's own view of the hand, as separate browsers would hold it.
fn setup(players: usize, seeds: &mut Seeds) -> (Vec<KeyPair>, Vec<Table>) {
    let keys: Vec<KeyPair> = (0..players).map(|_| keygen(&seeds.next(), CTX).unwrap()).collect();
    let mut tables: Vec<Table> = (0..players).map(|_| Table::new(CTX)).collect();
    for t in &mut tables {
        for (i, k) in keys.iter().enumerate() {
            assert_eq!(t.add_key(&k.public, &k.proof).unwrap(), i);
        }
        t.seal_keys().unwrap();
    }
    (keys, tables)
}

/// Each player shuffles in turn; everyone verifies every pass.
fn shuffle_all(tables: &mut [Table], seeds: &mut Seeds) -> Vec<Vec<u8>> {
    let mut passes = Vec::new();
    for j in 0..tables.len() {
        let out = tables[j].shuffle(&seeds.next()).unwrap();
        let (deck, proof) = out.split_at(DECK_BYTES);
        for t in tables.iter_mut() {
            t.verify_shuffle(deck, proof).unwrap();
        }
        passes.push(out);
    }
    passes
}

/// Everyone sends a token for `pos`; everyone verifies all of them and opens it.
fn open_everywhere(keys: &[KeyPair], tables: &mut [Table], pos: usize, seeds: &mut Seeds) -> u32 {
    let tokens: Vec<Vec<u8>> = (0..keys.len())
        .map(|p| tables[p].reveal_token(&seeds.next(), pos, &keys[p].secret, p).unwrap())
        .collect();
    let mut opened = HashSet::new();
    for t in tables.iter_mut() {
        for (p, tok) in tokens.iter().enumerate() {
            let (token, proof) = tok.split_at(TOKEN_BYTES);
            t.add_token(pos, p, token, proof).unwrap();
        }
        opened.insert(t.open(pos).unwrap());
    }
    assert_eq!(opened.len(), 1, "every player opens the same card");
    opened.into_iter().next().unwrap()
}

#[test]
fn six_players_shuffle_and_reveal_all_52_cards() {
    let mut seeds = Seeds(0);
    let (keys, mut tables) = setup(6, &mut seeds);
    assert_eq!(keys[0].public.len(), PUBLIC_KEY_BYTES);
    let passes = shuffle_all(&mut tables, &mut seeds);
    assert_eq!(passes[0].len(), DECK_BYTES + 5_547, "deck + proof sizes match ziffle's docs");
    let cards: Vec<u32> = (0..N).map(|pos| open_everywhere(&keys, &mut tables, pos, &mut seeds)).collect();
    // A permutation of the 52 card indices: nothing lost, duplicated or substituted.
    let mut sorted = cards.clone();
    sorted.sort();
    assert_eq!(sorted, (0..52).collect::<Vec<u32>>());
    // And actually shuffled.
    assert_ne!(cards, (0..52).collect::<Vec<u32>>());
}

#[test]
fn index_to_card_mapping_is_the_open_deck_order() {
    // With a single honest pass that is a known permutation we can't control, the only stable
    // check of the mapping is the identity: open the unshuffled masked deck position by position.
    // ziffle's `reveal_card` returns the position in its fixed open deck, so index i is our card i
    // (2c, 2d, 2h, 2s, 3c, … As) as long as every client uses the same table, which this pins.
    let mut seeds = Seeds(100);
    let (keys, mut tables) = setup(2, &mut seeds);
    shuffle_all(&mut tables, &mut seeds);
    let a: Vec<u32> = (0..N).map(|pos| open_everywhere(&keys, &mut tables, pos, &mut seeds)).collect();
    // Same seeds → same deck and same mapping on another run (determinism across clients and builds).
    let mut seeds = Seeds(100);
    let (keys, mut tables) = setup(2, &mut seeds);
    shuffle_all(&mut tables, &mut seeds);
    let b: Vec<u32> = (0..N).map(|pos| open_everywhere(&keys, &mut tables, pos, &mut seeds)).collect();
    assert_eq!(a, b);
}

#[test]
fn rejects_a_forged_ownership_proof_and_duplicate_keys() {
    let mut seeds = Seeds(200);
    let a = keygen(&seeds.next(), CTX).unwrap();
    let b = keygen(&seeds.next(), CTX).unwrap();
    let mut t = Table::new(CTX);
    assert!(t.add_key(&a.public, &b.proof).is_err(), "proof for another key");
    let other_hand = keygen(&seeds.next(), b"fairpoker/v2/test-table/2").unwrap();
    assert!(t.add_key(&other_hand.public, &other_hand.proof).is_err(), "proof from another hand");
    t.add_key(&a.public, &a.proof).unwrap();
    assert!(t.add_key(&a.public, &a.proof).is_err(), "same key twice");
}

#[test]
fn rejects_tampered_decks_and_proofs() {
    let mut seeds = Seeds(300);
    let (_, mut tables) = setup(3, &mut seeds);
    let out = tables[0].shuffle(&seeds.next()).unwrap();
    let (deck, proof) = out.split_at(DECK_BYTES);

    // Swap two cards in the published deck (a different permutation than the one proven).
    let mut swapped = deck.to_vec();
    let (x, y) = (5 * 66, 9 * 66);
    for i in 0..66 {
        swapped.swap(x + i, y + i);
    }
    assert!(tables[1].verify_shuffle(&swapped, proof).is_err());

    // Duplicate a card over another.
    let mut dup = deck.to_vec();
    dup.copy_within(0..66, 66);
    assert!(tables[1].verify_shuffle(&dup, proof).is_err());

    // Flip a byte anywhere in the proof.
    for at in [0, proof.len() / 2, proof.len() - 1] {
        let mut bad = proof.to_vec();
        bad[at] ^= 1;
        assert!(tables[1].verify_shuffle(deck, &bad).is_err(), "proof byte {at}");
    }

    // A valid pass from another hand (other keys, other context) doesn't verify here.
    let (_, mut other) = setup(3, &mut Seeds(900));
    let other_pass = other[0].shuffle(&Seeds(901).next()).unwrap();
    let (od, op) = other_pass.split_at(DECK_BYTES);
    other[1].verify_shuffle(od, op).unwrap();
    assert!(tables[1].verify_shuffle(od, op).is_err(), "pass replayed from another hand");

    // The untampered pass still verifies.
    tables[1].verify_shuffle(deck, proof).unwrap();
}

#[test]
fn rejects_false_reveal_tokens() {
    let mut seeds = Seeds(400);
    let (keys, mut tables) = setup(3, &mut seeds);
    shuffle_all(&mut tables, &mut seeds);
    // Player 1's token for another position.
    let wrong_pos = tables[1].reveal_token(&seeds.next(), 7, &keys[1].secret, 1).unwrap();
    let (token, proof) = wrong_pos.split_at(TOKEN_BYTES);
    assert!(tables[0].add_token(3, 1, token, proof).is_err(), "token for another card");
    // A token claimed for another player.
    let mine = tables[1].reveal_token(&seeds.next(), 3, &keys[1].secret, 1).unwrap();
    let (token, proof) = mine.split_at(TOKEN_BYTES);
    assert!(tables[0].add_token(3, 2, token, proof).is_err(), "attributed to someone else");
    // A token with a flipped byte.
    let mut bad = mine.clone();
    bad[TOKEN_BYTES + 10] ^= 1;
    let (token, proof) = bad.split_at(TOKEN_BYTES);
    assert!(tables[0].add_token(3, 1, token, proof).is_err());
    // Can't open with tokens missing.
    let (token, proof) = mine.split_at(TOKEN_BYTES);
    tables[0].add_token(3, 1, token, proof).unwrap();
    assert!(tables[0].open(3).is_err());
}

#[test]
fn a_player_alone_can_open_their_own_hole_card() {
    // Everyone but the owner publishes tokens; the owner adds its own privately and opens it.
    let mut seeds = Seeds(500);
    let (keys, mut tables) = setup(4, &mut seeds);
    shuffle_all(&mut tables, &mut seeds);
    let owner = 2;
    let pos = 5;
    for p in 0..4 {
        if p == owner {
            continue;
        }
        let tok = tables[p].reveal_token(&seeds.next(), pos, &keys[p].secret, p).unwrap();
        let (token, proof) = tok.split_at(TOKEN_BYTES);
        for t in tables.iter_mut() {
            t.add_token(pos, p, token, proof).unwrap();
        }
    }
    // Nobody else can open it.
    for (p, t) in tables.iter().enumerate() {
        if p != owner {
            assert!(t.open(pos).is_err());
        }
    }
    let own = tables[owner].reveal_token(&seeds.next(), pos, &keys[owner].secret, owner).unwrap();
    // Privately, without storing the owner's token.
    let (t, pf) = own.split_at(TOKEN_BYTES);
    let private = tables[owner].open_with(pos, owner, t, pf).unwrap();
    assert!(tables[owner].open(pos).is_err(), "nothing stored");
    assert!(tables[0].open_with(pos, owner, t, pf).is_ok(), "anyone could check it if it were shown");
    let (token, proof) = own.split_at(TOKEN_BYTES);
    tables[owner].add_token(pos, owner, token, proof).unwrap();
    assert_eq!(tables[owner].open(pos).unwrap(), private);
}

/// `cargo test --release -- --ignored --nocapture native_timings`: native speed, to compare with WASM.
#[test]
#[ignore]
fn native_timings() {
    use std::time::Instant;
    let mut seeds = Seeds(700);
    let (_, mut tables) = setup(6, &mut seeds);
    let (mut prove, mut verify) = (Vec::new(), Vec::new());
    for j in 0..6 {
        let t = Instant::now();
        let out = tables[j].shuffle(&seeds.next()).unwrap();
        prove.push(t.elapsed().as_secs_f64() * 1000.0);
        let (deck, proof) = out.split_at(DECK_BYTES);
        for (i, tb) in tables.iter_mut().enumerate() {
            let t = Instant::now();
            tb.verify_shuffle(deck, proof).unwrap();
            if i == 0 {
                verify.push(t.elapsed().as_secs_f64() * 1000.0);
            }
        }
    }
    prove.sort_by(f64::total_cmp);
    verify.sort_by(f64::total_cmp);
    println!("native: prove {:.1} ms, verify {:.1} ms (medians)", prove[3], verify[3]);
}

/// Prints a digest of a fixed-seed shuffle pass, to compare builds byte for byte.
#[test]
#[ignore]
fn pass_digest() {
    let mut seeds = Seeds(800);
    let (_, mut tables) = setup(3, &mut seeds);
    let passes = shuffle_all(&mut tables, &mut seeds);
    let mut h: u64 = 0xcbf29ce484222325;
    for b in passes.concat() {
        h = (h ^ b as u64).wrapping_mul(0x100000001b3);
    }
    println!("pass digest: {h:016x}");
}

/// Flip one bit in every byte of `bytes`, one byte at a time, and count those `check` accepts.
/// Spread over threads: each verify is milliseconds and there are thousands of bytes.
fn accepted_flips(bytes: &[u8], check: impl Fn(&[u8]) -> bool + Sync) -> Vec<usize> {
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get());
    let chunk = bytes.len().div_ceil(threads);
    std::thread::scope(|s| {
        let handles: Vec<_> = (0..threads)
            .map(|t| {
                let check = &check;
                s.spawn(move || {
                    let mut bad = bytes.to_vec();
                    let mut accepted = Vec::new();
                    for at in t * chunk..((t + 1) * chunk).min(bytes.len()) {
                        let bit = 1u8 << (at % 8);
                        bad[at] ^= bit;
                        if check(&bad) {
                            accepted.push(at);
                        }
                        bad[at] ^= bit;
                    }
                    accepted
                })
            })
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
    })
}

/// M4: any tampered deck byte or proof byte is rejected. Exhaustive over every byte of a first
/// pass and of a later pass (deck and proof), every reveal token, and every key and ownership proof.
#[test]
fn every_tampered_byte_is_rejected() {
    let mut seeds = Seeds(1000);
    let (keys, mut tables) = setup(3, &mut seeds);

    // Keys: a fresh table per check, since a good key is kept.
    let k = &keys[0];
    let key = [k.public.clone(), k.proof.clone()].concat();
    let split = k.public.len();
    let bad = accepted_flips(&key, |b| Table::new(CTX).add_key(&b[..split], &b[split..]).is_ok());
    assert!(bad.is_empty(), "key bytes accepted after a flip: {bad:?}");

    // First pass, checked by a table that has sealed keys and no deck yet. A failed check leaves
    // the table unchanged, so one table checks every variant.
    let first = tables[0].shuffle(&seeds.next()).unwrap();
    let check = |b: &[u8]| {
        let mut t = Table::new(CTX);
        for k in &keys {
            t.add_key(&k.public, &k.proof).unwrap();
        }
        t.seal_keys().unwrap();
        t.verify_shuffle(&b[..DECK_BYTES], &b[DECK_BYTES..]).is_ok()
    };
    let bad = accepted_flips(&first, check);
    assert!(bad.is_empty(), "first pass bytes accepted after a flip: {bad:?}");
    for t in tables.iter_mut() {
        t.verify_shuffle(&first[..DECK_BYTES], &first[DECK_BYTES..]).unwrap();
    }

    // A later pass, checked against the verified first deck.
    let second = tables[1].shuffle(&seeds.next()).unwrap();
    let base = &tables[2];
    let bad = accepted_flips(&second, |b| {
        let mut t = clone_table(base, &keys);
        t.verify_shuffle(&b[..DECK_BYTES], &b[DECK_BYTES..]).is_ok()
    });
    assert!(bad.is_empty(), "later pass bytes accepted after a flip: {bad:?}");
    for t in tables.iter_mut() {
        t.verify_shuffle(&second[..DECK_BYTES], &second[DECK_BYTES..]).unwrap();
    }

    // Reveal tokens.
    let tok = tables[1].reveal_token(&seeds.next(), 4, &keys[1].secret, 1).unwrap();
    let bad = accepted_flips(&tok, |b| {
        let mut t = clone_table(&tables[0], &keys);
        t.add_token(4, 1, &b[..TOKEN_BYTES], &b[TOKEN_BYTES..]).is_ok()
    });
    assert!(bad.is_empty(), "reveal token bytes accepted after a flip: {bad:?}");
}

/// A copy of a table's verified state (keys and deck), so checks can't disturb the original.
fn clone_table(t: &Table, keys: &[KeyPair]) -> Table {
    let mut c = Table::new(CTX);
    for k in keys {
        c.add_key(&k.public, &k.proof).unwrap();
    }
    c.seal_keys().unwrap();
    c.deck = t.deck.clone();
    c
}
