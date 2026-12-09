import crypto from 'node:crypto';
import { get, all, run, tx, addBalance, recordResult, now } from './db.js';
import { ApiError } from './errors.js';
const bad = (m, s=400) => { throw new ApiError(s,m); };
const COSTS=[3,10,50,100], MULT=[1.5,2,3,5,10,25,100,255], WT=[30,24,18,12,8,5,2,1], RTP=.95, SKIP=5;
const roll=()=>{let n=crypto.randomInt(0,2**32)/2**32*WT.reduce((a,b)=>a+b,0);for(let i=0;i<WT.length;i++){n-=WT[i];if(n<0)return i}return 0};
function state(uid){let r=get('SELECT * FROM pickaxe_state WHERE user_id=?',uid);if(!r){run('INSERT INTO pickaxe_state(user_id,difficulty) VALUES(?,?)',uid,roll());r=get('SELECT * FROM pickaxe_state WHERE user_id=?',uid)}return r}
export const pickaxe={
 state(u){const s=state(u.id);return {balance:get('SELECT balance FROM users WHERE id=?',u.id).balance,difficulty:s.difficulty,costs:COSTS,multipliers:MULT,skip:SKIP,spent:s.spent,won:s.won,inventory:all('SELECT prize,multiplier FROM pickaxe_inventory WHERE user_id=? ORDER BY id DESC LIMIT 40',u.id)}},
 hit(u,{costIndex}){costIndex=Number(costIndex);if(!Number.isInteger(costIndex)||costIndex<0||costIndex>=COSTS.length)bad('Неверная стоимость удара');return tx(()=>{const s=state(u.id),cost=COSTS[costIndex],m=s.difficulty,prize=Math.round(cost*MULT[m]),chance=Math.min(.9,RTP/MULT[m]),won=crypto.randomInt(0,1_000_000)/1_000_000<chance;if(addBalance(u.id,-cost,'pickaxe:hit')===null)bad('Недостаточно звёзд');let balance=get('SELECT balance FROM users WHERE id=?',u.id).balance;if(won){balance=addBalance(u.id,prize,'pickaxe:prize');run('INSERT INTO pickaxe_inventory(user_id,prize,multiplier,ts) VALUES(?,?,?,?)',u.id,prize,MULT[m],now());run('UPDATE pickaxe_state SET won=won+? WHERE user_id=?',prize,u.id)}run('UPDATE pickaxe_state SET spent=spent+?,difficulty=? WHERE user_id=?',cost,roll(),u.id);recordResult(u.id,'pickaxe', (won?prize:0)-cost);const next=state(u.id);return {won,prize:won?prize:0,multiplier:MULT[m],chance:chance*100,difficulty:next.difficulty,balance,spent:next.spent,wonTotal:next.won};});},
 skip(u){return tx(()=>{if(addBalance(u.id,-SKIP,'pickaxe:skip')===null)bad('Недостаточно звёзд');run('UPDATE pickaxe_state SET spent=spent+?,difficulty=? WHERE user_id=?',SKIP,roll(),u.id);const s=state(u.id);return {balance:get('SELECT balance FROM users WHERE id=?',u.id).balance,difficulty:s.difficulty,spent:s.spent}})}
};
