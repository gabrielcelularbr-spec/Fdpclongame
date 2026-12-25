import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { initializeApp, getApps } from 'firebase/app';
import { getAuth, signInAnonymously, signInWithCustomToken, onAuthStateChanged } from 'firebase/auth';
import { getFirestore, doc, setDoc, onSnapshot, runTransaction } from 'firebase/firestore';
import { DEFAULT_BLACK_CARDS, DEFAULT_WHITE_CARDS } from './data/cards';

// Caminho fixo do banco usado por este projeto.
const appId = 'jogo-clon';

const firebaseConfig = {
  apiKey: "AIzaSyDfMzSGjSqaA6zh_CqXLp8WDbd6HGYwsnA",
  authDomain: "jogo-clon.firebaseapp.com",
  projectId: "jogo-clon",
  storageBucket: "jogo-clon.firebasestorage.app",
  messagingSenderId: "364976544594",
  appId: "1:364976544594:web:a2c5251bcec93b74f4b88b",
  measurementId: "G-VC1TJGQBYP"
};

let parsedConfig = firebaseConfig;
try {
  if (typeof __firebase_config !== 'undefined' && __firebase_config) {
    const cfg = JSON.parse(__firebase_config);
    if (cfg && cfg.apiKey) parsedConfig = cfg;
  }
} catch {
  parsedConfig = firebaseConfig;
}

const isFirebaseEnabled = Boolean(parsedConfig && parsedConfig.apiKey);
let firebaseApp = null;
let auth = null;
let db = null;

if (isFirebaseEnabled) {
  firebaseApp = getApps().length ? getApps()[0] : initializeApp(parsedConfig);
  auth = getAuth(firebaseApp);
  db = getFirestore(firebaseApp);
}

function countBlanks(text) {
  if (!text) return 1;
  const matches = text.match(/_{4,}/g);
  return matches ? matches.length : 1;
}

function drawWhiteCards(deck, count, fallbackAll) {
  let pool = [...deck];
  const drawn = [];
  for (let i = 0; i < count; i++) {
    if (pool.length === 0) pool = [...fallbackAll].sort(() => Math.random() - 0.5);
    const text = pool.pop();
    drawn.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${i}`, text });
  }
  return { drawn, remainingDeck: pool };
}

const BOT_NAMES = ['Bot Caótico', 'Bot Tóxico', 'Bot Sem Noção', 'Bot do RH'];

export default function App() {
  const [user, setUser] = useState(null);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState('');
  const [nickname, setNickname] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [roomCode, setRoomCode] = useState('');
  const [room, setRoom] = useState(null);
  const [selectedCardIds, setSelectedCardIds] = useState([]);
  const [selectedSubmissionUid, setSelectedSubmissionUid] = useState(null);
  const [toast, setToast] = useState(null);

  const showToast = useCallback((message, type = 'info') => {
    setToast({ message, type });
    setTimeout(() => setToast((prev) => (prev?.message === message ? null : prev)), type === 'error' ? 7000 : 2600);
  }, []);

  useEffect(() => {
    if (!isFirebaseEnabled || !auth) {
      setAuthError('A configuração do Firebase não foi encontrada.');
      setAuthReady(true);
      return;
    }
    let signingIn = false;
    const unsub = onAuthStateChanged(auth, async (firebaseUser) => {
      if (firebaseUser) {
        setUser(firebaseUser);
        setAuthError('');
        setAuthReady(true);
        return;
      }
      if (signingIn) return;
      signingIn = true;
      try {
        if (typeof __initial_auth_token !== 'undefined' && __initial_auth_token) {
          await signInWithCustomToken(auth, __initial_auth_token);
        } else {
          await signInAnonymously(auth);
        }
      } catch (error) {
        setUser(null);
        setAuthError(`Não foi possível autenticar no Firebase: ${error?.message || 'erro desconhecido'}`);
        setAuthReady(true);
      }
    }, (error) => {
      setUser(null);
      setAuthError(`Falha na autenticação: ${error?.message || 'erro desconhecido'}`);
      setAuthReady(true);
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    if (!isFirebaseEnabled || !user || !roomCode) return;
    const ref = doc(db, 'artifacts', appId, 'public', 'data', 'rooms', roomCode);
    const unsub = onSnapshot(ref, (snap) => {
      if (snap.exists()) setRoom(snap.data());
    }, (error) => {
      showToast(`Erro ao atualizar a sala: ${error?.message || 'verifique as permissões do Firestore'}`, 'error');
    });
    return () => unsub();
  }, [user, roomCode, showToast]);

  const updateRoomData = useCallback(async (code, partial) => {
    if (!isFirebaseEnabled || !db) {
      showToast('Firebase não está configurado neste projeto.', 'error');
      return false;
    }
    if (!user) {
      showToast(authError || 'Aguarde a conexão com o Firebase e tente novamente.', 'error');
      return false;
    }
    try {
      const ref = doc(db, 'artifacts', appId, 'public', 'data', 'rooms', code);
      await setDoc(ref, partial, { merge: true });
      setRoom((current) => current && current.code === code ? { ...current, ...partial } : { ...partial });
      return true;
    } catch (error) {
      const detail = error?.code ? `${error.code}: ` : '';
      showToast(`Não foi possível salvar no servidor. ${detail}${error?.message || 'Confira as regras do Firestore.'}`, 'error');
      return false;
    }
  }, [user, authError, showToast]);

  const me = useMemo(() => room?.players?.find((p) => p.uid === user?.uid) || null, [room, user]);
  const isHost = Boolean(room && user && room.hostId === user.uid);
  const isJudge = Boolean(room && user && room.judgeId === user.uid);
  const blanksCount = useMemo(() => countBlanks(room?.currentBlackCard), [room?.currentBlackCard]);
  const hasSubmitted = Boolean(room && user && room.submissions?.[user.uid]);

  const shuffledSubmissions = useMemo(() => {
    if (!room?.submissions) return [];
    return Object.entries(room.submissions)
      .map(([uid, cards]) => ({ uid, cards }))
      .sort((a, b) => `${room.round}-${a.uid}`.localeCompare(`${room.round}-${b.uid}`));
  }, [room?.submissions, room?.round]);

  const handleCreateRoom = async () => {
    if (!user) return showToast(authError || 'Sem conexão com o Firebase. Não é possível criar sala.', 'error');
    if (!nickname.trim()) return showToast('Digite seu apelido!', 'error');
    const code = Math.random().toString(36).substring(2, 6).toUpperCase();
    const newRoom = {
      code,
      hostId: user.uid,
      status: 'lobby',
      round: 0,
      targetScore: 5,
      handSize: 5,
      judgeId: user.uid,
      currentBlackCard: '',
      players: [{ uid: user.uid, name: nickname.trim(), score: 0, hand: [], isBot: false }],
      submissions: {},
      revealIndex: 0,
      winnerInfo: null,
    };
    const saved = await updateRoomData(code, newRoom);
    if (!saved) return;
    setRoomCode(code);
    setRoom(newRoom);
    showToast(`Sala ${code} criada!`, 'success');
  };

  const handleJoinRoom = async () => {
    if (!user) return showToast(authError || 'Sem conexão com o Firebase. Não é possível entrar.', 'error');
    if (!nickname.trim()) return showToast('Digite seu apelido!', 'error');
    const code = joinCode.trim().toUpperCase();
    if (code.length < 4) return showToast('Código inválido.', 'error');
    try {
      const ref = doc(db, 'artifacts', appId, 'public', 'data', 'rooms', code);
      let joinedRoom = null;
      await runTransaction(db, async (transaction) => {
        const snap = await transaction.get(ref);
        if (!snap.exists()) throw new Error('Sala não encontrada. Confira o código.');
        const existing = snap.data();
        const currentPlayers = Array.isArray(existing.players) ? existing.players : [];
        const alreadyInRoom = currentPlayers.some((player) => player.uid === user.uid);
        const players = alreadyInRoom ? currentPlayers : [
          ...currentPlayers,
          { uid: user.uid, name: nickname.trim(), score: 0, hand: [], isBot: false }
        ];
        if (!alreadyInRoom) transaction.update(ref, { players });
        joinedRoom = { ...existing, players };
      });
      setRoom(joinedRoom);
      setRoomCode(code);
      showToast(`Entrou na sala ${code}!`, 'success');
    } catch (error) {
      showToast(error?.message || 'Não foi possível entrar. Verifique o código e as permissões do Firestore.', 'error');
    }
  };

  const handleAddBot = async () => {
    if (!room) return;
    const idx = room.players.filter((p) => p.isBot).length;
    const bot = { uid: `bot-${Date.now()}-${idx}`, name: BOT_NAMES[idx % BOT_NAMES.length], score: 0, hand: [], isBot: true };
    await updateRoomData(room.code, { players: [...room.players, bot] });
  };

  const handleStartGame = async () => {
    if (!room || room.players.length < 3) return showToast('Mínimo 3 jogadores (ou bots).', 'error');
    let deckBlack = [...DEFAULT_BLACK_CARDS].sort(() => Math.random() - 0.5);
    let deckWhite = [...DEFAULT_WHITE_CARDS].sort(() => Math.random() - 0.5);
    const currentBlackCard = deckBlack.pop();
    const blanks = countBlanks(currentBlackCard);
    const judgeId = room.players[0].uid;
    const submissions = {};
    const players = room.players.map((p) => {
      const { drawn, remainingDeck } = drawWhiteCards(deckWhite, 5, DEFAULT_WHITE_CARDS);
      deckWhite = remainingDeck;
      if (p.isBot && p.uid !== judgeId) {
        submissions[p.uid] = drawn.slice(0, blanks).map((c) => c.text);
        return { ...p, score: 0, hand: drawn.slice(blanks) };
      }
      return { ...p, score: 0, hand: drawn };
    });
    const status = Object.keys(submissions).length >= players.filter((p) => p.uid !== judgeId).length ? 'judging' : 'choosing';
    setSelectedCardIds([]);
    setSelectedSubmissionUid(null);
    await updateRoomData(room.code, { status, round: 1, judgeId, currentBlackCard, players, submissions, revealIndex: 0, winnerInfo: null, deckBlack, deckWhite });
  };

  const handleToggleCard = (id) => {
    if (isJudge || hasSubmitted) return;
    setSelectedCardIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= blanksCount ? [...prev.slice(1), id] : [...prev, id]);
  };

  const handleSubmitCards = async () => {
    if (!room || !me || selectedCardIds.length !== blanksCount) return;
    const chosen = selectedCardIds.map((id) => me.hand.find((c) => c.id === id)?.text).filter(Boolean);
    const submissions = { ...(room.submissions || {}), [user.uid]: chosen };
    const players = room.players.map((p) => p.uid === user.uid ? { ...p, hand: p.hand.filter((c) => !selectedCardIds.includes(c.id)) } : p);
    const status = Object.keys(submissions).length >= players.filter((p) => p.uid !== room.judgeId).length ? 'judging' : 'choosing';
    setSelectedCardIds([]);
    await updateRoomData(room.code, { players, submissions, status, revealIndex: 0 });
  };

  const handleNextRound = async () => {
    if (!room) return;
    let deckBlack = [...(room.deckBlack || [])];
    let deckWhite = [...(room.deckWhite || [])];
    if (!deckBlack.length) deckBlack = [...DEFAULT_BLACK_CARDS].sort(() => Math.random() - 0.5);
    const currentBlackCard = deckBlack.pop();
    const blanks = countBlanks(currentBlackCard);
    const nextJudgeId = room.players[(room.players.findIndex((p) => p.uid === room.judgeId) + 1) % room.players.length].uid;
    const submissions = {};
    const players = room.players.map((p) => {
      let hand = [...(p.hand || [])];
      if (p.uid !== nextJudgeId && hand.length < 5) {
        const { drawn, remainingDeck } = drawWhiteCards(deckWhite, 5 - hand.length, DEFAULT_WHITE_CARDS);
        hand = [...hand, ...drawn];
        deckWhite = remainingDeck;
      }
      if (p.isBot && p.uid !== nextJudgeId) {
        submissions[p.uid] = hand.slice(0, blanks).map((c) => c.text);
        hand = hand.slice(blanks);
      }
      return { ...p, hand };
    });
    const status = Object.keys(submissions).length >= players.filter((p) => p.uid !== nextJudgeId).length ? 'judging' : 'choosing';
    setSelectedCardIds([]);
    setSelectedSubmissionUid(null);
    await updateRoomData(room.code, { status, round: (room.round || 1) + 1, judgeId: nextJudgeId, currentBlackCard, players, submissions, revealIndex: 0, winnerInfo: null, deckBlack, deckWhite });
  };

  if (!authReady) return <div className="min-h-screen bg-neutral-950 text-white flex items-center justify-center">Carregando...</div>;

  return (
    <div className="min-h-screen bg-neutral-950 text-white p-4 max-w-md mx-auto flex flex-col gap-4">
      {toast && <div className={`fixed top-4 left-1/2 -translate-x-1/2 z-50 ${toast.type === 'error' ? 'bg-red-600 text-white' : 'bg-yellow-400 text-black'} text-xs font-black px-4 py-2 rounded-full`}>{toast.message}</div>}

      {!room ? (
        <div className="m-auto w-full bg-neutral-900 border border-neutral-800 rounded-3xl p-5 space-y-4">
          <div className="text-center">
            <h1 className="text-4xl font-black">S.D.P.</h1>
            <p className="text-xs text-neutral-400">{user ? '🟢 Conectado' : '🔴 Sem conexão'}</p>
            {authError && <p className="text-xs text-red-300 break-words">{authError}</p>}
          </div>
          <input value={nickname} onChange={(e) => setNickname(e.target.value)} placeholder="Seu apelido" className="w-full bg-neutral-950 border border-neutral-700 rounded-xl px-4 py-3 text-sm font-bold" />
          <button onClick={handleCreateRoom} disabled={!user} className="w-full disabled:opacity-40 bg-yellow-400 text-black font-black py-3.5 rounded-xl text-sm">Criar Nova Sala</button>
          <div className="flex gap-2">
            <input value={joinCode} onChange={(e) => setJoinCode(e.target.value.toUpperCase())} placeholder="CÓDIGO" maxLength={4} className="w-28 text-center bg-neutral-950 border border-neutral-700 rounded-xl px-3 py-3 text-sm font-black" />
            <button onClick={handleJoinRoom} disabled={!user} className="flex-1 disabled:opacity-40 bg-neutral-800 text-white font-black py-3 rounded-xl text-sm">Entrar</button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between bg-neutral-900 border border-neutral-800 rounded-2xl px-4 py-2.5">
            <span className="font-black text-yellow-400">Sala {room.code}</span>
            <span className="text-xs font-bold">Rodada {room.round || '-'}</span>
            <button onClick={() => { setRoom(null); setRoomCode(''); }} className="text-xs text-neutral-400">Sair</button>
          </div>

          {room.status === 'lobby' && (
            <div className="space-y-3">
              <div className="flex justify-between items-center">
                <h2 className="text-sm font-black">Jogadores ({room.players.length})</h2>
                {isHost && <button onClick={handleAddBot} className="text-xs bg-neutral-800 text-yellow-400 px-3 py-1 rounded-full font-black">+ Bot</button>}
              </div>
              {room.players.map((p) => (
                <div key={p.uid} className="bg-neutral-900 rounded-xl px-4 py-2.5 text-sm font-bold flex justify-between">
                  <span>{p.name}</span>
                  {p.uid === room.hostId && <span className="text-yellow-400 text-xs">HOST</span>}
                </div>
              ))}
              {isHost && <button onClick={handleStartGame} className="w-full bg-yellow-400 text-black font-black py-4 rounded-2xl">Iniciar Partida</button>}
            </div>
          )}

          {room.status !== 'lobby' && (
            <>
              <div className="bg-black border-2 border-neutral-700 rounded-3xl p-5 space-y-2">
                <p className="text-[10px] font-black uppercase text-yellow-400">{isJudge ? 'Você é o Juiz' : `Escolha ${blanksCount}`}</p>
                <p className="text-lg font-black">{room.currentBlackCard}</p>
              </div>

              {room.status === 'choosing' && !isJudge && !hasSubmitted && (
                <div className="space-y-3">
                  <div className="flex gap-3 overflow-x-auto pb-2">
                    {(me?.hand || []).map((card) => (
                      <button key={card.id} onClick={() => handleToggleCard(card.id)} className={`shrink-0 w-40 min-h-[160px] bg-white text-black rounded-2xl p-3 text-left font-black text-sm border-4 ${selectedCardIds.includes(card.id) ? 'border-yellow-400' : 'border-neutral-200'}`}>
                        {card.text}
                      </button>
                    ))}
                  </div>
                  <button onClick={handleSubmitCards} disabled={selectedCardIds.length !== blanksCount} className="w-full bg-yellow-400 disabled:bg-neutral-800 text-black font-black py-3.5 rounded-2xl">
                    Enviar ({selectedCardIds.length}/{blanksCount})
                  </button>
                </div>
              )}

              {room.status === 'judging' && shuffledSubmissions[room.revealIndex || 0] && (
                <div className="space-y-3">
                  <div className="bg-white text-black rounded-3xl p-6 font-black text-xl">
                    {shuffledSubmissions[room.revealIndex || 0].cards.join(' / ')}
                  </div>
                  {isJudge && (
                    <div className="grid grid-cols-2 gap-2">
                      <button onClick={() => updateRoomData(room.code, { revealIndex: Math.max(0, (room.revealIndex || 0) - 1) })} className="bg-neutral-800 py-3 rounded-xl font-black">← Anterior</button>
                      <button onClick={() => updateRoomData(room.code, { revealIndex: Math.min(shuffledSubmissions.length - 1, (room.revealIndex || 0) + 1) })} className="bg-neutral-800 py-3 rounded-xl font-black">Próxima →</button>
                      <button onClick={async () => {
                        const sub = shuffledSubmissions[room.revealIndex || 0];
                        setSelectedSubmissionUid(sub.uid);
                        const winner = room.players.find((p) => p.uid === sub.uid);
                        const players = room.players.map((p) => p.uid === sub.uid ? { ...p, score: (p.score || 0) + 1 } : p);
                        const over = ((winner?.score || 0) + 1) >= (room.targetScore || 5);
                        await updateRoomData(room.code, { players, status: over ? 'game_over' : 'round_end', winnerInfo: { uid: winner.uid, name: winner.name, cards: sub.cards } });
                      }} className="col-span-2 bg-yellow-400 text-black py-3.5 rounded-xl font-black">Eleger esta carta</button>
                    </div>
                  )}
                </div>
              )}

              {(room.status === 'round_end' || room.status === 'game_over') && (
                <div className="bg-neutral-900 border border-yellow-400 rounded-3xl p-5 text-center space-y-3">
                  <p className="text-xs font-black text-yellow-400">{room.status === 'game_over' ? 'Campeão!' : 'Ponto da Rodada'}</p>
                  <p className="text-2xl font-black">{room.winnerInfo?.name}</p>
                  {isHost && (
                    <button onClick={room.status === 'game_over' ? handleStartGame : handleNextRound} className="w-full bg-yellow-400 text-black font-black py-3.5 rounded-2xl">
                      {room.status === 'game_over' ? 'Jogar Novamente' : 'Próxima Rodada →'}
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
