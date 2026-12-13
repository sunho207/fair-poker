//! Fair Poker's bridge to `ziffle` (mental poker: ElGamal cards under a joint
//! key, Bayer–Groth 2012 shuffle proofs, DLEQ reveal tokens) for the browser.
//!
//! Everything crosses the boundary as bytes in arkworks' compressed canonical
//! encoding, and all randomness comes from a 32-byte seed the caller draws from
//! `crypto.getRandomValues` for each call.
//!
//! `Table` keeps one hand's verified state: players' keys, the joint key, the
//! current verified deck, and verified reveal tokens per deck position. Nothing
//! unverified is ever stored, so every operation works on checked data only.

use ark_serialize::{CanonicalDeserialize, CanonicalSerialize};
use ark_std::rand::{SeedableRng, rngs::StdRng};
use wasm_bindgen::prelude::*;
use ziffle::{
    AggregatePublicKey, AggregateRevealToken, MaskedDeck, OwnershipProof, PublicKey, RevealToken, RevealTokenProof,
    SecretKey, Shuffle, ShuffleProof, Verified,
};

/// An error message; becomes a JavaScript `Error` at the boundary (and stays plain Rust in native tests).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(pub String);

fn err(message: &str) -> Error {
    Error(message.to_string())
}

impl From<Error> for JsValue {
    fn from(e: Error) -> JsValue {
        JsError::new(&e.0).into()
    }
}

/// Cards in a deck.
pub const N: usize = 52;
/// Serialized sizes (compressed), from ziffle's documentation; checked in tests.
pub const PUBLIC_KEY_BYTES: usize = 33;
pub const DECK_BYTES: usize = 66 * N;
pub const TOKEN_BYTES: usize = 33;

fn rng(seed: &[u8]) -> Result<StdRng, Error> {
    let seed: [u8; 32] = seed.try_into().map_err(|_| err("seed must be 32 bytes"))?;
    Ok(StdRng::from_seed(seed))
}

fn ser<T: CanonicalSerialize>(t: &T) -> Vec<u8> {
    let mut out = Vec::with_capacity(t.compressed_size());
    t.serialize_compressed(&mut out).expect("writing to a Vec cannot fail");
    out
}

fn de<T: CanonicalDeserialize + CanonicalSerialize>(bytes: &[u8], what: &str) -> Result<T, Error> {
    // Validating deserialization: points must be on the curve, in the right subgroup.
    let mut reader = bytes;
    let value = T::deserialize_compressed(&mut reader).map_err(|_| Error(format!("malformed {what}")))?;
    if !reader.is_empty() {
        return Err(Error(format!("trailing bytes after {what}")));
    }
    // One encoding per value. arkworks ignores the spare low bits of a compressed point's flag
    // byte, so without this a flipped bit there decodes to the same point: a different byte string
    // that still verifies. Signed records must pin exactly what was played, so re-encode and compare.
    if ser(&value) != bytes {
        return Err(Error(format!("non-canonical {what}")));
    }
    Ok(value)
}

/// A player's hand key: secret scalar, public key and proof of owning it.
#[wasm_bindgen]
pub struct KeyPair {
    secret: Vec<u8>,
    public: Vec<u8>,
    proof: Vec<u8>,
}

#[wasm_bindgen]
impl KeyPair {
    #[wasm_bindgen(getter)]
    pub fn secret(&self) -> Vec<u8> {
        self.secret.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn public(&self) -> Vec<u8> {
        self.public.clone()
    }
    #[wasm_bindgen(getter)]
    pub fn proof(&self) -> Vec<u8> {
        self.proof.clone()
    }
}

/// Generate a hand key bound to `ctx` (e.g. "fairpoker/v2/<table>/<hand>").
#[wasm_bindgen]
pub fn keygen(seed: &[u8], ctx: &[u8]) -> Result<KeyPair, Error> {
    let (sk, pk, proof) = Shuffle::<N>::default().keygen(&mut rng(seed)?, ctx);
    Ok(KeyPair { secret: ser(&sk), public: ser(&pk), proof: ser(&proof) })
}

/// One hand's verified state.
#[wasm_bindgen]
pub struct Table {
    shuffle: Shuffle<N>,
    ctx: Vec<u8>,
    keys: Vec<(PublicKey, Verified<PublicKey>)>,
    apk: Option<AggregatePublicKey>,
    deck: Option<Verified<MaskedDeck<N>>>,
    tokens: Vec<Vec<(usize, Verified<RevealToken>)>>,
}

#[wasm_bindgen]
impl Table {
    #[wasm_bindgen(constructor)]
    pub fn new(ctx: &[u8]) -> Table {
        Table {
            shuffle: Shuffle::default(),
            ctx: ctx.to_vec(),
            keys: Vec::new(),
            apk: None,
            deck: None,
            tokens: vec![Vec::new(); N],
        }
    }

    /// Check a player's ownership proof and add their key. Returns the player's index.
    #[wasm_bindgen(js_name = addKey)]
    pub fn add_key(&mut self, public: &[u8], proof: &[u8]) -> Result<usize, Error> {
        if self.apk.is_some() {
            return Err(err("keys are sealed"));
        }
        let pk: PublicKey = de(public, "public key")?;
        let proof: OwnershipProof = de(proof, "ownership proof")?;
        let verified = proof.verify(pk, &self.ctx).ok_or_else(|| err("ownership proof is invalid"))?;
        if self.keys.iter().any(|(k, _)| *k == pk) {
            return Err(err("duplicate public key"));
        }
        self.keys.push((pk, verified));
        Ok(self.keys.len() - 1)
    }

    /// Fix the set of players and compute the joint key. Returns it (for logs).
    #[wasm_bindgen(js_name = sealKeys)]
    pub fn seal_keys(&mut self) -> Result<Vec<u8>, Error> {
        if self.keys.len() < 2 {
            return Err(err("need at least two keys"));
        }
        let verified: Vec<Verified<PublicKey>> = self.keys.iter().map(|(_, v)| *v).collect();
        let apk = AggregatePublicKey::new(&verified);
        self.apk = Some(apk);
        Ok(ser(&apk))
    }

    fn apk(&self) -> Result<AggregatePublicKey, Error> {
        self.apk.ok_or_else(|| err("keys not sealed yet"))
    }

    /// Shuffle and re-mask the current deck (the open deck if none yet).
    /// Returns the new deck followed by its proof; the caller publishes both,
    /// and everyone (the caller included) applies it with `verifyShuffle`.
    pub fn shuffle(&self, seed: &[u8]) -> Result<Vec<u8>, Error> {
        let apk = self.apk()?;
        let mut rng = rng(seed)?;
        let (deck, proof) = match &self.deck {
            None => self.shuffle.shuffle_initial_deck(&mut rng, apk, &self.ctx),
            Some(prev) => self.shuffle.shuffle_deck(&mut rng, apk, prev, &self.ctx),
        };
        let mut out = ser(&deck);
        out.extend(ser(&proof));
        Ok(out)
    }

    /// Verify a shuffle pass against the current deck; on success it becomes the current deck.
    #[wasm_bindgen(js_name = verifyShuffle)]
    pub fn verify_shuffle(&mut self, deck: &[u8], proof: &[u8]) -> Result<(), Error> {
        let apk = self.apk()?;
        let next: MaskedDeck<N> = de(deck, "deck")?;
        let proof: ShuffleProof<N> = de(proof, "shuffle proof")?;
        let verified = match &self.deck {
            None => self.shuffle.verify_initial_shuffle(apk, next, proof, &self.ctx),
            Some(prev) => self.shuffle.verify_shuffle(apk, prev, next, proof, &self.ctx),
        }
        .ok_or_else(|| err("shuffle proof is invalid"))?;
        self.deck = Some(verified);
        for t in &mut self.tokens {
            t.clear();
        }
        Ok(())
    }

    /// This player's reveal token for a deck position, with its DLEQ proof (token ‖ proof).
    #[wasm_bindgen(js_name = revealToken)]
    pub fn reveal_token(&self, seed: &[u8], position: usize, secret: &[u8], player: usize) -> Result<Vec<u8>, Error> {
        let card = self.card(position)?;
        let sk: SecretKey = de(secret, "secret key")?;
        let (pk, _) = self.keys.get(player).ok_or_else(|| err("no such player"))?;
        let (token, proof) = card.reveal_token(&mut rng(seed)?, &sk, *pk, &self.ctx);
        let mut out = ser(&token);
        out.extend(ser(&proof));
        Ok(out)
    }

    /// Verify a player's reveal token for a position and keep it.
    #[wasm_bindgen(js_name = addToken)]
    pub fn add_token(&mut self, position: usize, player: usize, token: &[u8], proof: &[u8]) -> Result<(), Error> {
        let card = self.card(position)?;
        let (_, vpk) = self.keys.get(player).ok_or_else(|| err("no such player"))?;
        let token: RevealToken = de(token, "reveal token")?;
        let proof: RevealTokenProof = de(proof, "reveal token proof")?;
        let verified = proof
            .verify(*vpk, token, card, &self.ctx)
            .ok_or_else(|| err("reveal token proof is invalid"))?;
        let slot = &mut self.tokens[position];
        if slot.iter().any(|(p, _)| *p == player) {
            return Err(err("duplicate reveal token"));
        }
        slot.push((player, verified));
        Ok(())
    }

    /// Open a position once every player's token is in: the card's index 0–51 in the open deck.
    pub fn open(&self, position: usize) -> Result<u32, Error> {
        let card = self.card(position)?;
        let slot = &self.tokens[position];
        if slot.len() != self.keys.len() {
            return Err(err("missing reveal tokens"));
        }
        let tokens: Vec<Verified<RevealToken>> = slot.iter().map(|(_, t)| *t).collect();
        let index = self
            .shuffle
            .reveal_card(AggregateRevealToken::new(&tokens), card)
            .ok_or_else(|| err("tokens do not open this card"))?;
        Ok(index as u32)
    }

    /// Open a position privately with one more player's token (verified here, not stored): how a
    /// hole card's owner sees it from everyone else's published tokens plus its own, which it keeps
    /// to itself unless it shows the card.
    #[wasm_bindgen(js_name = openWith)]
    pub fn open_with(&self, position: usize, player: usize, token: &[u8], proof: &[u8]) -> Result<u32, Error> {
        let card = self.card(position)?;
        let (_, vpk) = self.keys.get(player).ok_or_else(|| err("no such player"))?;
        let token: RevealToken = de(token, "reveal token")?;
        let proof: RevealTokenProof = de(proof, "reveal token proof")?;
        let verified = proof
            .verify(*vpk, token, card, &self.ctx)
            .ok_or_else(|| err("reveal token proof is invalid"))?;
        let slot = &self.tokens[position];
        if slot.iter().any(|(p, _)| *p == player) {
            return Err(err("duplicate reveal token"));
        }
        if slot.len() + 1 != self.keys.len() {
            return Err(err("missing reveal tokens"));
        }
        let mut tokens: Vec<Verified<RevealToken>> = slot.iter().map(|(_, t)| *t).collect();
        tokens.push(verified);
        let index = self
            .shuffle
            .reveal_card(AggregateRevealToken::new(&tokens), card)
            .ok_or_else(|| err("tokens do not open this card"))?;
        Ok(index as u32)
    }

    fn card(&self, position: usize) -> Result<ziffle::MaskedCard, Error> {
        self.deck
            .as_ref()
            .ok_or_else(|| err("no verified deck yet"))?
            .get(position)
            .ok_or_else(|| err("no such position"))
    }
}

#[cfg(test)]
mod tests;
