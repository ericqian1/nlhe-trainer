// The Donkey Test: 52 multiple-choice questions rebuilt from the pokerbug blog's
// series on the old donkeytest.com quiz (which never published its answers).
//
// Question: { n, topic, game, stacks?, pos?, hero?, streets?, read?, ask?, options, key, why, disputed? }
//   hero / street cards: 'AsKs' style. streets: [name, cards, what happened].
//   key: 1-based index of the option the test most likely wanted.
//   disputed: why strong players, or modern play, pick something else.

export const TOPICS = ['Preflop', 'Postflop', 'Tournament', 'Hand reading', 'Concepts'];

const TF = ['True', 'False'];
const BOARD = ['Good', 'Bad', 'Neutral'];

export const QUESTIONS = [
  {
    n: 1, topic: 'Concepts', game: 'Heads-up',
    ask: 'You shove all-in preflop against an opponent who calls with any two cards. Which is the worst hand to do it with?',
    options: ['7-2 offsuit', 'K-2 offsuit', '3-2 offsuit'], key: 3,
    why: 'Against a random hand only equity counts: 32o has about 32%, 72o about 35%, K2o over 50%.',
  },
  {
    n: 2, topic: 'Preflop', game: '$5/$10 · 9-handed · online', pos: 'UTG', hero: 'KsJd',
    streets: [['Preflop', '', 'You are first to act.']],
    options: ['Call', 'Fold', 'Raise', 'Raise ⅓, fold ⅓, call ⅓', 'Raise 50%, fold 50%', 'Raise 80%, call 20%'], key: 2,
    why: 'Eight players are behind you and the hands that continue often dominate KJo.',
  },
  {
    n: 3, topic: 'Preflop', game: '$25/$50 · full ring', stacks: '$5,000 stacks, BB has $1,500', pos: 'BTN', hero: 'TsTd',
    streets: [['Preflop', '', 'A tight-aggressive player raises to $200 in middle position. You call. The BB shoves for $1,500 and the raiser folds.']],
    options: ['Fold', 'Call'], key: 2,
    why: 'You call $1,300 to win about $1,925, so you need about 40%. TT has more than that against a 30bb squeeze range.',
  },
  {
    n: 4, topic: 'Tournament', game: 'Tournament · 200/400, ante 50 · 9-handed', stacks: 'You have 4,000, everyone covers you', pos: 'SB', hero: 'Ah8h',
    streets: [['Preflop', '', 'UTG, seat 3 and the button limp.']],
    read: 'UTG has often folded to raises.',
    options: ['Fold', 'Push all-in', 'Call', 'Raise to between 1,500 and 2,500'], key: 2,
    why: 'With 10bb and more than 5bb already in the middle, a shove wins the pot often and A8s has equity when called.',
  },
  {
    n: 5, topic: 'Tournament', game: 'Early tournament · 200/400, ante 25 · 9-handed', stacks: 'You have 14,000', pos: 'CO', hero: 'Ah9c',
    streets: [['Preflop', '', 'You open to 1,200. The button folds, the SB shoves for 4,000 total and the BB folds.']],
    options: ['Fold', 'Call'], key: 2,
    why: 'You call 2,800 to win about 5,800, so you need about 33%. A9o has that unless he only reshoves strong hands.',
  },
  {
    n: 6, topic: 'Preflop', game: '$5/$10 · full ring', pos: 'CO', hero: 'QhJc',
    streets: [['Preflop', '', 'It folds to you.']],
    options: ['Fold', 'Call', 'Raise'], key: 3,
    why: 'A standard cutoff open: three players left to act and position after the flop most of the time.',
    disputed: 'Some winning pros fold, and one reviewer thought the test wanted that. Raising is standard today.',
  },
  {
    n: 7, topic: 'Preflop', game: '$5/$10 · 10-handed', stacks: 'About $1,000 stacks', pos: 'BB', hero: 'KhKd',
    streets: [['Preflop', '', 'A solid player limps UTG. A tight player in middle position raises to $40, a tight-aggressive player behind makes it $150 and the button makes it $500, half his stack.']],
    options: ['Move all-in', 'Call', 'Fold', 'Call, and go all-in if the flop has no ace'], key: 3,
    why: 'The test takes "tight" literally: a cold 4-bet for half a stack over two tight raises is meant to be AA.',
    disputed: 'Many good players refused to fold. Folding is defensible only against real nits; against anyone else, get it in.',
  },
  {
    n: 8, topic: 'Postflop', game: '$5/$10 · full ring', stacks: '$1,000 stacks', pos: 'BTN', hero: '9h9s',
    streets: [
      ['Preflop', '', 'A tight, inexperienced player opens to $40 from early position. You call and the blinds fold.'],
      ['Flop', '9cKdAs', 'He bets $60, you raise to $200, he re-raises to $500.'],
    ],
    options: ['Raise all-in', 'Fold', 'Min-raise to $800'], key: 1,
    why: 'Only AA and KK beat you (6 combos). AK alone is 9, and an inexperienced player overplays weaker aces too.',
  },
  {
    n: 9, topic: 'Preflop', game: '$5/$10 · 6-max', stacks: 'About $2,000 stacks', pos: 'BB', hero: '8s8c',
    streets: [['Preflop', '', 'A passive player raises to $40 in middle position and the button re-raises to $70.']],
    options: ['Fold', 'Call, and semi-bluff all-in on a low flop', 'Call', 'Raise to $180 half the time, call half', 'Raise to $225 25% of the time, call 75%'], key: 3,
    why: 'It costs $60 more with 200bb behind: a cheap price to flop a set, and 88 is sometimes best unimproved.',
    disputed: 'Players in one forum poll split almost evenly between calling and folding.',
  },
  {
    n: 10, topic: 'Preflop', game: '$5/$10 · full ring', stacks: '$1,000 stacks', pos: 'BB', hero: 'AsQs',
    streets: [['Preflop', '', 'An unknown player raises to $40 in middle position. A tight button re-raises to $140.']],
    options: ['Call', 'Raise', 'Fold', 'Call ⅓, fold ⅓, raise ⅓', 'All-in 10%, fold 90%', 'All-in 10%, call 90%'], key: 3,
    why: 'Out of position against a tight 3-bet, AQ is often dominated, and the first raiser can still 4-bet.',
  },
  {
    n: 11, topic: 'Postflop', game: '$5/$10 · full ring', stacks: 'About $1,200 stacks', pos: 'BB', hero: 'KhKc',
    streets: [
      ['Preflop', '', 'UTG raises to $50 and gets two callers. You re-raise to $250 and all three call.'],
      ['Flop', 'Qd8c3h', 'You bet $300 and UTG calls. A middle-position player shoves for about $650 more.'],
    ],
    options: ['Call all-in', 'Fold'], key: 2,
    why: 'A shove over a bet and a call on a dry board is very often a set, and UTG is still behind you.',
    disputed: 'You need only about 20%, so if he can shove AQ or KQ here, calling is right.',
  },
  {
    n: 12, topic: 'Postflop', game: '$5/$10 · 6-max', stacks: 'He has $400', pos: 'BTN', hero: 'AcAh',
    streets: [
      ['Preflop', '', 'A weak player opens to $40 in the cutoff. You re-raise to $140 and he calls.'],
      ['Flop', 'Kd6s4s', 'He leads $100 into $295.'],
    ],
    options: ['Call', 'Raise', 'Fold'], key: 2,
    why: 'He has less than the pot behind and is not folding a king or a draw. Put him all-in now.',
  },
  {
    n: 13, topic: 'Concepts', game: 'Probability',
    ask: 'A fair coin comes up heads 4 times in a row. You flip it again.',
    options: ['Bet on tails', "It doesn't matter, it's still 50/50", 'Bet on heads'], key: 2,
    why: 'Flips are independent. Past results do not change the next one.',
  },
  {
    n: 14, topic: 'Preflop', game: '$5/$10 · 10-handed', stacks: '$1,000 stacks', pos: 'MP', hero: '5d5c',
    streets: [['Preflop', '', 'An unknown player opens UTG to $40.']],
    options: ['Raise', 'Fold', 'Call', 'All-in 10%, call 90%', 'Raise to $130 30%, call 70%', 'Raise to $175 30%, call 70%'], key: 3,
    why: 'Stacks are 25 times the call, enough to set-mine against a live UTG range that pays off.',
    disputed: 'Modern solvers mostly fold 55 here, with many players still to act.',
  },
  {
    n: 15, topic: 'Postflop', game: '$5/$10 · full ring', stacks: 'About $1,000 stacks', pos: 'BTN', hero: 'AsKs',
    streets: [
      ['Preflop', '', 'Two players limp. You raise to $60 and only the middle-position limper calls.'],
      ['Flop', 'Ad9c5h', 'He leads $80 into about $145.'],
    ],
    read: 'His range: low and middle pairs, suited connectors, small broadways, weak suited aces.',
    options: ['Call', 'Raise to $250', 'Raise to $375', 'Fold', 'All-in', 'Call to trap him, raise the river'], key: 2,
    why: 'You are well ahead of that range. A normal raise builds the pot and still gets called by weaker aces.',
    disputed: 'Calling is also good: it keeps his weaker hands in.',
  },
  {
    n: 16, topic: 'Preflop', game: '$5/$10 · 9-handed', stacks: 'About $1,000 stacks', pos: 'SB', hero: '5c7c',
    streets: [['Preflop', '', 'Three players limp.']],
    read: 'Your image is tricky and tight-aggressive.',
    options: ['Fold', 'Call', 'Raise', 'All-in 2%, call 98%', 'Big raise 50%, call 50%'], key: 2,
    why: 'You pay $5 to win $45 with a hand that can make straights and flushes. Raising bloats a multiway pot out of position.',
  },
  {
    n: 17, topic: 'Preflop', game: '$5/$10 · 10-handed', stacks: 'About $1,000 stacks', pos: 'UTG', hero: 'JsTh',
    streets: [['Preflop', '', 'You are first to act.']],
    read: 'The table mixes aggressive and passive players. Your image is tight-aggressive.',
    options: ['Mostly limp, sometimes raise', 'Mostly limp, sometimes fold', 'Mostly limp, sometimes raise or fold', 'Limp', 'Fold', 'Raise'], key: 5,
    why: 'JTo from first position is out of position and often dominated, whether you limp or raise.',
  },
  {
    n: 18, topic: 'Tournament', game: 'Tournament · 100/200', pos: 'CO', hero: 'AhAd',
    streets: [['Preflop', '', 'A novice calling station raises UTG to 500.']],
    options: ['Call', 'Raise to 1,000', 'Raise to 1,600', 'Raise to 800', 'Raise to 2,300'], key: 5,
    why: 'He calls too much, so charge the most. The biggest size makes the most money.',
  },
  {
    n: 19, topic: 'Concepts', game: '$1/$2', stacks: 'Everyone has $50,000', pos: 'BB',
    streets: [['Preflop', '', 'The button raises to $7 and accidentally shows you A♣A♦. He knows you saw them.']],
    ask: 'What is your strategy?',
    options: ['Fold all hands', 'Call with any two, re-raise with KK, QQ, JJ', 'Call with any pair or suited connector, fold the rest', 'Call with any two, never re-raise', 'Call with any two, re-raise only KK', 'Call with any two, re-raise only AA'], key: 4,
    why: 'You know his exact hand with 25,000bb behind, so any two cards can call $5 more. Re-raising only puts money in as the underdog.',
  },
  {
    n: 20, topic: 'Postflop', game: '$5/$10 · full ring', stacks: 'About $1,000 stacks', pos: 'UTG', hero: 'JsJh',
    streets: [
      ['Preflop', '', 'You open. An expert in the SB calls and the BB folds.'],
      ['Flop', '2s2cTd', 'He leads $80, you raise to $250, he re-raises to $650.'],
    ],
    read: 'You are tight-aggressive and rarely bluff.',
    options: ['Raise all-in', 'Fold', 'Call, fold the turn if he bets again', "Call, get it in on the turn if there's no overcard", 'Call, get it in on the turn regardless'], key: 2,
    why: 'An expert who knows you rarely bluff is still happy to play for stacks. That is TT, a deuce or a bigger pair.',
    disputed: 'Reviewers called it close to break-even, and some would not fold an overpair.',
  },
  {
    n: 21, topic: 'Postflop', game: '$5/$10 · 7-handed', stacks: 'About $3,000 stacks', pos: 'BTN', hero: 'As6s',
    streets: [
      ['Preflop', '', 'You open to $40 and the BB calls.'],
      ['Flop', 'Ac6dJh', 'He bets $80, you call.'],
      ['Turn', '7s', 'He bets $200, you raise to $400, he re-raises to $800, you call.'],
      ['River', '2s', 'He shoves for $1,900.'],
    ],
    read: 'The BB is tight.',
    options: ['Fold', 'Call'], key: 1,
    why: 'You need about 34%. A tight player who bets, re-raises and shoves has sets and better two pair too often.',
    disputed: 'Close. If he can do this with AK or AQ even some of the time, it is a call.',
  },
  {
    n: 22, topic: 'Hand reading', game: '9-handed', pos: 'MP', hero: '2s2c',
    streets: [
      ['Preflop', '', 'You open-limp and six players see the flop.'],
      ['Flop', 'QsJc2d', 'It checks to you and you bet the pot. A player behind raises, you shove, he snap-calls.'],
    ],
    read: 'He is an average tight-aggressive player.',
    ask: 'What is his most likely hand?',
    options: ['AQ', 'QJ', 'KT', 'QQ', 'JJ', 'Q2', 'J2'], key: 2,
    why: 'He limped along, so QQ, JJ and AQ (which usually raise) are less likely. QJ limps, raises this flop and snap-calls.',
  },
  {
    n: 23, topic: 'Postflop', game: '$10/$20 · 9-handed', stacks: 'About $2,000 stacks', pos: 'BB', hero: '7c3c',
    streets: [
      ['Preflop', '', 'Four players limp and you check.'],
      ['Flop', '5cTc9h', 'You bet $100 and get three callers.'],
      ['Turn', '6c', 'You bet $200. The first caller min-raises to $400, another player calls, and you call.'],
      ['River', 'Td', 'You check. The min-raiser bets $180 and the other player raises to $600.'],
    ],
    options: ['Fold', 'Call', 'Raise'], key: 1,
    why: 'Every flush with a higher club than your 7 beats you, and so do full houses. A bet and a raise from two players is rarely just trips or a straight.',
  },
  {
    n: 24, topic: 'Tournament', game: 'Late in a big tournament · 1,000/2,000', stacks: 'You have 118,000, among the chip leaders', pos: 'BB', hero: 'Tc5d',
    streets: [['Preflop', '', 'The cutoff shoves his last 10,000 and the SB folds.']],
    options: ['Fold', 'Call'], key: 2,
    why: 'It costs 8,000 of your 118,000 to win at least 13,000 and knock a player out.',
    disputed: 'The source of this key folded, but expected the test to want a call. You need about 38% before antes, and T5o has only about 32% if he shoves the best 40% of hands. Folding is better unless antes are big or he shoves nearly anything.',
  },
  {
    n: 25, topic: 'Tournament', game: 'Heads-up sit & go · middle stages', pos: 'SB / BTN', hero: '8d4c',
    streets: [['Preflop', '', 'You act first. The original does not say how deep the stacks are.']],
    read: 'Your opponent is not very aggressive.',
    options: ['Fold', 'Raise', 'Call', 'Raise 10%, call 80%, fold 10%', 'Fold 80%, call 20%'], key: 3,
    why: 'You have position and a passive opponent, so a cheap flop is worth it.',
    disputed: 'Some would raise or fold. Both depend on the stacks, which the test leaves out.',
  },
  {
    n: 26, topic: 'Tournament', game: 'Sit & go · 100/200', stacks: 'You have 1,000, everyone else about 5,000', pos: 'MP', hero: 'Th3s',
    streets: [['Preflop', '', 'It folds to you. The original does not give the payouts or players left.']],
    options: ['Fold', 'Raise', 'All-in', 'Call'], key: 3,
    why: "The source's logic: at 5bb the blinds are about to eat your stack, so take the fold equity now.",
    disputed: 'A strong reviewer folds, and so would we: several players can still call, and T3o is a poor hand to be called with.',
  },
  {
    n: 27, topic: 'Postflop', game: '$5/$10 · 9-handed', stacks: '$1,000 stacks', pos: 'BB', hero: '2h4c',
    streets: [
      ['Preflop', '', 'A tight-aggressive player limps in middle position and you check.'],
      ['Flop', '2s4h7d', 'You bet $35 and he raises to $120.'],
    ],
    options: ['Fold', 'Raise all-in'], key: 1,
    why: 'The test reads a tight limper who raises this board as a set. Your shove risks 100bb for a small pot.',
    disputed: 'A strong reviewer found shoving slightly better: overpairs and 7x also raise. With a call on offer, you would call.',
  },
  {
    n: 28, topic: 'Postflop', game: '$5/$10 · 6-max', stacks: '$2,000 stacks', pos: 'UTG', hero: 'AcKc',
    streets: [
      ['Preflop', '', 'You open and a tight-aggressive player calls in the cutoff.'],
      ['Flop', 'AsKd8h', 'You bet $60, he raises to $180, you re-raise to $580, he shoves. It is about $1,400 more to you.'],
    ],
    options: ['Call', 'Fold'], key: 2,
    why: 'With only gutshot draws on this board, a tight player 200bb deep has 88 or a chopping AK. Calling only breaks even against exactly those, and AA or KK makes it a fold.',
    disputed: 'It becomes a call if he shoves A8 or bluffs more than occasionally.',
  },
  {
    n: 29, topic: 'Concepts', game: 'Bankroll',
    ask: 'True or false: $5,000 is an acceptable bankroll for a professional playing $5/$10 no-limit live.',
    options: TF, key: 2,
    why: 'That is five buy-ins. A normal downswing can wipe it out.',
  },
  {
    n: 30, topic: 'Concepts', game: 'Position',
    ask: 'True or false: position matters less in no-limit than in limit because you can move all-in at any time, and the deeper the stacks, the less it matters.',
    options: TF, key: 2,
    why: 'It is the reverse. Position matters more in no-limit, and more the deeper you are.',
  },
  {
    n: 31, topic: 'Hand reading', game: '$10/$20', stacks: '$2,000 stacks', pos: 'UTG', hero: 'AsKs',
    streets: [
      ['Preflop', '', 'You limp. The player on your left raises to $100, you re-raise to $360, he calls.'],
      ['Flop', 'AhAc4c', 'You bet $320, he calls.'],
      ['Turn', '8h', 'You both check.'],
      ['River', '2d', 'You bet $600, he calls.'],
    ],
    read: 'He is tight-aggressive and makes big bluffs and big calls. You look tricky and have shown bluffs.',
    ask: 'What is his most likely hand?',
    options: ['AK', 'KK', '44', '88'], key: 2,
    why: 'He only ever calls. 44, 88 or AK would raise or bet the turn at some point. KK is the pair that calls you down.',
  },
  {
    n: 32, topic: 'Preflop', game: '9-handed',
    ask: 'True or false: playing A-T offsuit from early position at a 9-handed table is usually unprofitable, even for most professionals.',
    options: TF, key: 1,
    why: 'ATo is dominated by many of the hands that continue. From UTG it is a fold or, at best, close to break-even.',
    disputed: 'The source of this key answered False, but thought the test marked that wrong.',
  },
  {
    n: 33, topic: 'Postflop', game: '$5/$10', stacks: '$1,000 stacks', pos: 'LP', hero: '4h4s',
    streets: [
      ['Preflop', '', 'An early-position player limps and you limp. The SB folds and the BB checks.'],
      ['Flop', '4d5h7c', 'The BB bets $30, the limper folds, you raise to $100, the BB re-raises to $400.'],
    ],
    read: 'The BB is tight (plays 15% of hands, raises 5%) and aggressive on flops.',
    options: ['Raise', 'Raise all-in', 'Fold'], key: 3,
    why: 'The test wants you to believe the tight re-raise: straights and bigger sets.',
    disputed: 'Many posters refused, and we agree. He also has two pair, and you have about 35% against a straight. Calling (not offered) or getting it in is better.',
  },
  {
    n: 34, topic: 'Postflop', game: '$5/$10', stacks: 'About $1,250 stacks', pos: 'BB', hero: 'KsAc',
    streets: [
      ['Preflop', '', 'A tight-passive player limps in early position. You raise to $40, he calls.'],
      ['Flop', '2cKdQs', 'You bet $60, he calls.'],
      ['Turn', 'Kc', 'You bet $140, he raises to $280, you call.'],
      ['River', '9h', 'You check, he shoves for $875.'],
    ],
    options: ['Fold', 'Call'], key: 1,
    why: 'A tight-passive player who raises the turn and shoves the river has a full house (KQ, QQ, 22) or JT, which just made a straight.',
    disputed: 'Close. You need about 35%, so a few KJ or KT make it a call.',
  },
  {
    n: 35, topic: 'Postflop', game: '$10/$20', stacks: 'About $2,200 stacks', pos: 'MP', hero: 'AdQs',
    streets: [
      ['Preflop', '', 'UTG limps. You raise to $80. The button, BB and UTG call.'],
      ['Flop', 'AhThQd', 'UTG bets $200 into $330 and you raise to $600. The others fold and UTG shoves for $1,900 total.'],
    ],
    read: 'UTG limps too much, raises only strong hands, is passive postflop and inexperienced.',
    options: ['Call', 'Fold'], key: 1,
    why: 'You need about 31%. You beat AT, QT and the big draws, and lose only to KJ and TT, plus a few AA and QQ.',
    disputed: 'If he is truly passive he never shoves AT or a draw, and it is a fold.',
  },
  {
    n: 36, topic: 'Postflop', game: '$5/$10 · 9-handed', stacks: 'About $1,000 stacks', pos: 'EP', hero: 'AhAd',
    streets: [
      ['Preflop', '', 'UTG limps. You raise to $50. Two middle-position players and UTG call.'],
      ['Flop', 'Th2d4h', 'UTG checks and you bet $200 into $215. A loose-passive middle-position player shoves for $750 more. The others fold.'],
    ],
    options: ['Fold', 'Call all-in'], key: 2,
    why: 'You need about 35%. A loose player has overpairs, top pair and flush draws here, and you hold the ace of hearts.',
  },
  {
    n: 37, topic: 'Postflop', game: '$10/$20 · 9-handed', stacks: '$2,000 stacks', pos: 'SB', hero: 'TcTs',
    streets: [
      ['Preflop', '', 'UTG and the button limp, you complete. The BB raises to $120, UTG calls, the button folds, you call.'],
      ['Flop', 'QdJcTd', 'You check, the BB bets $200, UTG folds, you call.'],
      ['Turn', 'Js', 'You check, the BB bets $300.'],
    ],
    read: 'The BB is an unknown tight-aggressive player (plays 20%, raises 10%).',
    options: ['Fold', 'Raise', 'Call, then check-call the river', 'Call, then check-fold the river', 'Call, then bet out on the river', 'Call, then check-raise the river'], key: 2,
    why: 'You filled up. AA, KK, AQ, AK and diamonds all pay now, and many river cards kill the action.',
  },
  {
    n: 38, topic: 'Preflop', game: '$10/$20 · 8-handed', stacks: '$2,000 stacks', pos: 'SB', hero: 'KhKc',
    streets: [['Preflop', '', 'A tight-aggressive player raises UTG to $80. A very tight, very aggressive player re-raises to $240 in middle position. It folds to you.']],
    options: ['Fold', 'Call', 'Raise', 'Raise all-in', 'Raise small'], key: 2,
    why: 'Against a range this tight, a 4-bet folds out what you beat. Calling keeps QQ and AK in.',
    disputed: 'A 4-bet or shove is also good at 100bb, and is the normal modern play.',
  },
  {
    n: 39, topic: 'Postflop', game: '$5/$10 · 8-handed', stacks: 'You have $1,800, he has $1,700', pos: 'LP', hero: '7h7c',
    streets: [
      ['Preflop', '', 'You open to $40, the BB re-raises to $120, you call.'],
      ['Flop', 'KsQc7d', 'He bets $160, you call.'],
      ['Turn', 'Jh', 'He bets $400, you call.'],
      ['River', 'Tc', 'He shoves for about $1,000.'],
    ],
    read: 'The BB is a solid tight-aggressive player.',
    options: ['Call', 'Fold'], key: 2,
    why: 'Any ace or nine makes a straight, and AA and AK just got there. KK, QQ and JJ beat you too.',
  },
  {
    n: 40, topic: 'Postflop', game: '$5/$10 · 6-max', stacks: '$1,000 stacks', pos: 'BTN', hero: '6c6d',
    streets: [
      ['Preflop', '', 'It folds to you. You raise to $40 and the BB calls.'],
      ['Flop', '2c3dQs', 'The BB checks.'],
    ],
    ask: 'Is this flop good or bad for you?',
    options: BOARD, key: 1,
    why: 'Dry, one overcard, and it misses most of what the BB calls with. Bet it.',
  },
  {
    n: 41, topic: 'Postflop', game: '$5/$10 · 9-handed', stacks: '$1,250 stacks', pos: 'MP', hero: 'Tc8c',
    streets: [
      ['Preflop', '', 'UTG limps and you limp. The button, SB and BB are in too.'],
      ['Flop', '3cKc4c', 'The blinds check, UTG bets $20, you raise to $100, UTG calls and the rest fold.'],
      ['Turn', 'Kh', 'UTG checks, you bet $200, he calls.'],
      ['River', 'Qh', 'He checks, you bet $330, he check-raises all-in for your last $610.'],
    ],
    read: 'UTG limps 40% of hands and raises 10%.',
    options: ['Fold', 'Call'], key: 1,
    why: 'You need only about 24%, but a check-raise all-in on this paired board is almost always a higher flush or a full house.',
  },
  {
    n: 42, topic: 'Hand reading', game: '$5/$10 · 9-handed', stacks: 'UTG $1,300, SB $1,000, CO $70',
    streets: [
      ['Preflop', '', 'UTG raises to $40, the CO calls, you re-raise to $120. The SB and UTG call, and the CO calls all-in.'],
      ['Flop', '6c7c4d', 'The SB, UTG and you check.'],
      ['Turn', 'Ah', 'UTG bets $160 into about $440, you call, the SB folds.'],
      ['River', 'Kd', 'UTG bets $350 into about $760.'],
    ],
    read: 'UTG is a mediocre pro (plays 17%, raises 4%), aggressive postflop, and respects you. The SB is weak and calls re-raises light.',
    ask: 'What does UTG hold?',
    options: ['67 suited', 'AA', 'KK', '77, 66 or 44', 'AK', 'A♣ with another club', '89 suited'], key: 5,
    why: 'A 4% raiser checks the low flop, bets when the ace comes and bets bigger when the king comes. Sets would bet this wet flop.',
  },
  {
    n: 43, topic: 'Hand reading', game: 'Tournament · 300/600, ante 75 · 9-handed', stacks: 'SB 60,000, UTG 100,000, BB 12,000',
    streets: [
      ['Preflop', '', 'UTG limps, the SB completes, the BB checks.'],
      ['Flop', '8s6s3d', 'The blinds check and UTG bets 3,000. The SB calls, the BB raises to 6,000, UTG re-raises to 12,000. The SB calls after long thought and the BB calls all-in.'],
      ['Turn', 'Kh', 'The SB and UTG check.'],
      ['River', '3s', 'The SB bets 10,000 into 40,000 and UTG calls quickly.'],
    ],
    read: 'The SB is a known tournament pro. UTG is weak-tight.',
    ask: 'What did they hold?',
    options: ['SB AA, BB a set, UTG a flush draw', 'SB a draw, BB flopped two pair, UTG AA', 'SB a set, BB 99 or better, UTG a flush draw', 'SB flopped two pair, BB a draw, UTG A8'], key: 2,
    why: 'The SB calls twice, checks the turn, then bets when the flush lands. UTG limped a big pair and slowed down. The BB got a random two pair in.',
  },
  {
    n: 44, topic: 'Postflop', game: '$5/$10 · 6-max', stacks: '$1,000 stacks', pos: 'MP', hero: 'AhKh',
    streets: [
      ['Preflop', '', 'A loose-aggressive player opens UTG to $40. You re-raise to $130, he calls.'],
      ['Flop', '3h4h8c', 'He checks, you bet $185 into $275, he check-raises all-in.'],
    ],
    options: ['Call', 'Fold'], key: 1,
    why: 'You need about 34%. The nut flush draw with two overcards has about half the equity against pairs and some against sets.',
  },
  {
    n: 45, topic: 'Preflop', game: '$5/$10 · 6-max', stacks: '$1,000 stacks', pos: 'UTG', hero: '7c7d',
    streets: [['Preflop', '', 'You are first to act.']],
    read: 'Your opponents are straightforward.',
    options: ['Raise', 'Fold', 'Call'], key: 1,
    why: 'A standard 6-max open. Straightforward players fold often and tell you when they have you beat.',
  },
  {
    n: 46, topic: 'Postflop', game: '$5/$10 · 7-handed', stacks: '$1,000 stacks', pos: 'LP', hero: 'As4s',
    streets: [
      ['Preflop', '', 'It folds to you. You raise to $40 and the BB calls.'],
      ['Flop', 'AdJc2c', 'He checks, you bet $60, he check-raises to $180.'],
    ],
    read: 'You have no reads.',
    options: ['Call, fold to a strong turn bet', 'Call, raise the turn', 'Call, call a strong turn bet', 'Fold', 'Raise', 'Shove'], key: 4,
    why: 'The test treats an unknown check-raise as strong and your kicker as worthless.',
    disputed: 'You need only about 27% and he can have club draws, so modern play mostly calls once and folds to a big turn bet.',
  },
  {
    n: 47, topic: 'Concepts', game: 'Vocabulary',
    ask: '"Your reverse implied odds are terrible" means:',
    options: ["You're short, so implied odds don't matter", "You'll either win a big pot or lose a small one", "You're deep, so implied odds matter", "You're out of position, so move in or fold", "You'll either win a small pot or lose a big one", 'Implied odds are good for you, bad for your opponent'], key: 5,
    why: 'When you are ahead nobody pays you, and when the pot gets big you are behind.',
  },
  {
    n: 48, topic: 'Preflop', game: '$5/$10 · 9-handed', stacks: '$1,500 stacks', pos: 'BB', hero: 'AhKc',
    streets: [['Preflop', '', 'A tight-aggressive player opens to $40 in middle position. Another one re-raises to $140 on the button. The SB folds.']],
    read: 'Your image is tight-aggressive, but you were just caught bluffing.',
    options: ['Fold', 'Call', 'Re-raise', 'Shove all-in'], key: 1,
    why: 'The test takes two tight players at their word: you are out of position, and racing or dominated.',
    disputed: 'Today AKo is a 4-bet here. A button 3-bet is too wide to fold to unless both players are very tight.',
  },
  {
    n: 49, topic: 'Postflop', game: '$5/$10', stacks: '$1,000 stacks', pos: 'LP',
    streets: [
      ['Preflop', '', 'You open to $40. A loose-aggressive BB makes it $130 and you call.'],
      ['Flop', '2c6dTs', 'He bets $200.'],
    ],
    read: 'He re-raises from the blinds a lot. You are both loose-aggressive and have been bluffing each other.',
    ask: 'Which hand is best to shove with here?',
    options: ['88', 'AK', 'A9', 'QJ'], key: 2,
    why: 'AK has six outs against most pairs, beats his bluffs when called, and makes AA and KK less likely. 88 would rather call.',
  },
  {
    n: 50, topic: 'Postflop', game: '$25/$50', stacks: '$5,000 stacks', pos: 'CO', hero: '6h6c',
    streets: [
      ['Preflop', '', 'An unknown UTG player raises to $200. A skilled loose-aggressive player calls in middle position and you call.'],
      ['Flop', 'Jc2d6s', 'UTG bets $400, middle position calls, you raise to $1,400. UTG folds and middle position re-raises to $3,400.'],
    ],
    read: 'Your image is tight.',
    options: ['Fold', 'All-in'], key: 2,
    why: 'Only JJ beats you, and he would often re-raise that preflop. Never fold middle set here.',
  },
  {
    n: 51, topic: 'Postflop', game: '$50/$100 · 4-handed', stacks: '$50,000 stacks', pos: 'BTN', hero: 'Ac9c',
    streets: [
      ['Preflop', '', 'You raise to $500 and the BB calls.'],
      ['Flop', 'As9s8c', 'He checks, you bet $2,000, he calls.'],
      ['Turn', '9d', 'You both check.'],
      ['River', '2s', 'He leads $15,000 into $5,000. You have about $47,500 behind.'],
    ],
    read: 'You are a tight-aggressive mid-stakes pro with your whole bankroll on the table. He is a top New York pro, tricky and aggressive. You think he is representing a flush.',
    options: ['Call', 'Raise all-in', 'Fold'], key: 1,
    why: 'The test wants the safe choice: a flush may not call a shove, and your whole bankroll is in play.',
    disputed: 'Only A♥A♦ beats you. With a normal bankroll, shove: a flush or a smaller full house can call.',
  },
  {
    n: 52, topic: 'Postflop', game: '$5/$10 · 6-max', stacks: '$1,000 stacks', pos: 'UTG', hero: 'AsTs',
    streets: [
      ['Preflop', '', 'You open and the BB calls.'],
      ['Flop', '2h9hJc', 'He checks.'],
    ],
    read: 'The BB is loose-aggressive but has lately been check-folding flops.',
    options: ['Good flop, bet', 'Bad flop, check', 'Good flop, check', 'Bad flop, bet'], key: 4,
    why: 'The board missed you and suits his calling range, but he has been giving up, so a bet still profits.',
  },
];

// Split 'AsKd' into ['As', 'Kd'].
export const splitCards = (s) => (s || '').match(/../g) || [];

// answers: { [n]: chosen option, 1-based }. Unanswered questions count as wrong.
export function scoreTest(answers, questions = QUESTIONS) {
  const missed = questions.filter((q) => answers[q.n] !== q.key);
  const topics = TOPICS.map((topic) => {
    const qs = questions.filter((q) => q.topic === topic);
    return { topic, total: qs.length, right: qs.filter((q) => answers[q.n] === q.key).length };
  });
  return {
    total: questions.length,
    right: questions.length - missed.length,
    answered: questions.filter((q) => answers[q.n]).length,
    missed: missed.map((q) => q.n),
    missedDisputed: missed.filter((q) => q.disputed && answers[q.n]).length,
    topics,
  };
}
