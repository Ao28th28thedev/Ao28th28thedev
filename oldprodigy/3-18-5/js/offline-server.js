/*
 * Offline replacement for the Prodigy servers that the Arena and Rune Run need.
 *
 * In 3-18-5 the season leaderboard, matchmaking, PvP rooms, runes, bounties and
 * "secure" battles all lived on servers that are gone. The battle engine, bounty
 * generator and loot tables they used are still inside game.min.js, so this file
 * answers the same requests locally using that code.
 *
 * Progress is kept in player.state, so it is part of the exported character save.
 * game.min.js calls installOfflineServer() when the login screen opens.
 */
(function() {
	"use strict";

	var RUNE_STATE = "elementalGuardian-offline",
		ARENA_STATE = "offlineArena",
		LOADOUT_COUNT = 3,
		SLOTS_PER_UNIT = 3,
		BOUNTY_COUNT = 3,
		MEMBER_BOUNTY_COUNT = 1,
		// Enemy AI skill (0-10): how often it plays its best move, and how rarely it misses.
		SKILL = { easy: 3, medium: 5, hard: 7, "bounty-boss": 8, guardian: 9 },
		DAY_MS = 864e5,
		BOT_ID = 9e8,
		BOT_COUNT = 29,
		ROOM_PREFIX = "offline-",
		ARENA_POINTS = { win: 100, draw: 50, loss: 25 },
		WEEKLY_MATCHES = 10,
		WEEKLY_BONUS = 1000,
		SEASON_REWARDS = [
			{ type: "boots", id: 26, points: 500 },
			{ type: "boots", id: 42, points: 1500 },
			{ type: "weapon", id: 102, points: 3000 },
			{ type: "weapon", id: 119, points: 6000 }
		],
		GRAND_PRIZE = { type: "hat", id: 185, requirement: { type: "rank", value: 10 } };

	window.installOfflineServer = function(prodigy) {
		if (prodigy.offlineServerInstalled) return;
		prodigy.offlineServerInstalled = true;

		var _ = window._,
			load = window.importer,
			items = load(8).a,
			shared = load(18),
			engine = load(89),
			rules = load(28).a,
			ItemStorage = load(323).a,
			services = prodigy.gameContainer;

		function player() {
			return services.get("5d5-bbf2").player;
		}

		function data(type, id) {
			var item = items.getItem(type, id);
			return item ? item.data : null;
		}

		function clone(value) {
			return JSON.parse(JSON.stringify(value));
		}

		// ------------------------------------------------------------------
		// Rune Run: character data (tier, runes, loadouts, bounties)
		// ------------------------------------------------------------------

		function runeData() {
			var saved = player().state.get(RUNE_STATE);
			if (!saved) {
				saved = {
					egInfo: { tier: 1 },
					inventory: { orb: [] },
					loadouts: _.times(LOADOUT_COUNT, function() {
						return { orbs: _.times(3 * SLOTS_PER_UNIT, _.constant(0)) };
					}),
					runs: []
				};
				player().state.set(RUNE_STATE, saved);
			}
			return saved;
		}

		function saveRuneData() {
			player().state.set(RUNE_STATE, runeData());
		}

		function addRune(id, quantity) {
			var runes = runeData().inventory.orb,
				owned = _.find(runes, { ID: id });
			if (owned) owned.quantity += quantity;
			else runes.push({ ID: id, quantity: quantity });
			saveRuneData();
		}

		var itemStorage = new ItemStorage(),
			dataProvider = {
				getBountyTier: function() { return runeData().egInfo.tier; },
				getItemStorage: function() { return itemStorage; },
				getItemTable: function(id) { return data("itemTable", id); },
				getEncounterData: function() { return data("generic", 4); },
				getPet: function(id) {
					var pet = data("pet", id);
					return pet ? { ID: id, element: pet.element, bench: pet.bench } : null;
				},
				getBountyPetIDs: function() { return data("generic", 3).bountyPetIDs; },
				getBountyRunConfig: function(tier, isMember) {
					return data("generic", 3).tiers[tier][isMember ? "member" : "nonMember"];
				},
				getBountyNameIDs: function() { return _.map(items.data.bountyName, "ID"); },
				getBountyName: function(id) { return data("bountyName", id); },
				getPetName: function(id) { return data("pet", id).name; }
			};

		function newRun() {
			var bounties = new shared.BountyGenerator(dataProvider).getBounties(BOUNTY_COUNT, MEMBER_BOUNTY_COUNT);
			return {
				bounties: bounties.map(function(bounty) {
					var affix = data("affix", bounty.affixID);
					return {
						name: bounty.name,
						petID: bounty.petID,
						affixID: bounty.affixID,
						statBonus: { type: affix.type, amount: affix.amount },
						isMember: bounty.isMember,
						bountyLoot: bounty.bountyLoot,
						randomLootItemTableIds: bounty.randomLootItemTableIds
					};
				}),
				pets: [],
				bountyIdx: -1,
				loadoutIdx: -1,
				status: "initialized",
				expires: Date.now() + 1e3 * data("generic", 3).bountyDurationSeconds
			};
		}

		function currentRun() {
			return _.last(runeData().runs);
		}

		function listRuns() {
			var saved = runeData(),
				run = currentRun(),
				accepted = run && run.status === "accepted";
			if (!run || run.status === "finished") saved.runs = _.compact([ run, newRun() ]);
			else if (!accepted && run.expires <= Date.now()) saved.runs = [ newRun() ];
			saveRuneData();
			var response = clone(saved.runs);
			response.forEach(function(entry) {
				entry.tsExpireDelta = entry.expires - Date.now();
			});
			// A finished run is reported once, so the board can play its completion scene.
			saved.runs = [ currentRun() ];
			return { runs: response };
		}

		// ------------------------------------------------------------------
		// Rune Run: battles
		// ------------------------------------------------------------------

		var AFFIX_TYPES = {
				hearts: engine.EAffixType.HpBonus,
				damage: engine.EAffixType.DamageBonus,
				"bonus-criticalChance": engine.EAffixType.BonusCriticalHitChance
			},
			battle = null;

		function toAffix(id) {
			var affix = data("affix", id);
			if (!affix || !AFFIX_TYPES[affix.type]) return null;
			return {
				type: AFFIX_TYPES[affix.type],
				scope: engine.EAffixScope.Unit,
				amount: affix.amount
			};
		}

		function toSpell(slot) {
			var spell = data("spell", slot.ID),
				aoe = !!spell && spell.targetType === "aoe",
				// Same costs as the spell buttons: wand and relic spells cost one more.
				cost = (aoe ? 3 : 0) + (slot.type && slot.type !== load(61).a.Native ? 1 : 0);
			return {
				id: slot.ID,
				tier: spell && spell.tier || 1,
				element: spell ? spell.element : "",
				target: aoe ? engine.ESpellTarget.Team : engine.ESpellTarget.Unit,
				energyCost: cost,
				locked: !!slot.locked,
				unlockLevel: slot.unlockLevel,
				type: slot.type
			};
		}

		function baseUnit(fields) {
			return _.assign({
				accuracy: 1,
				criticalHitChance: rules.criticalChance,
				criticalHitBonusDamage: rules.criticalBonus,
				powerStat: 5,
				healthStat: 5,
				affixes: []
			}, fields);
		}

		// The battle screen can't load a wizard without a full name, which "Offline Mode" wizards lack.
		// It still shows the player's own name, so the fallback is never visible.
		function wizardAppearance(wizard) {
			var appearance = clone(wizard.appearance.getData()),
				names = _.groupBy(items.data.name, "data.type");
			[ "first", "middle", "last" ].forEach(function(part, type) {
				if (!appearance.name[part]) appearance.name[part] = names[type][0].ID;
			});
			return appearance;
		}

		function homeUnits(request) {
			var saved = runeData(),
				run = currentRun(),
				loadoutIndex = request.type === "guardian" ? request.loadoutIndex : run && run.loadoutIdx,
				loadout = saved.loadouts[loadoutIndex >= 0 ? loadoutIndex : 0],
				units = [],
				position = 0;
			player().kennel.petTeam.forEach(function(creature, slot) {
				if (!creature) return;
				var health = request.teamCurrentHP[position++];
				if (!(health > 0)) return;
				var runes = loadout.orbs.slice(slot * SLOTS_PER_UNIT, (slot + 1) * SLOTS_PER_UNIT),
					affixes = _.compact(runes.map(function(id) {
						return id > 0 ? toAffix(data("orb", id).affixIDs[0]) : null;
					})),
					isWizard = creature === player(),
					// Hearts runes add up instead of compounding, matching the health the client sends.
					hearts = 1 + _.sumBy(_.filter(affixes, { type: engine.EAffixType.HpBonus }), "amount"),
					maxHealth = Math.min(Math.round(creature.getMaxHearts() * hearts), 5e4);
				_.remove(affixes, { type: engine.EAffixType.HpBonus });
				if (isWizard && creature.getDamageBonus() > 1) affixes.push({
					type: engine.EAffixType.DamageBonus,
					scope: engine.EAffixScope.Unit,
					amount: creature.getDamageBonus() - 1
				});
				units.push(baseUnit({
					type: isWizard ? engine.EUnitType.Wizard : engine.EUnitType.Pet,
					appearance: isWizard ? { wizardAppearance: wizardAppearance(creature) } : { ID: creature.getID() },
					equipment: isWizard ? clone(creature.equipment.getData()) : null,
					nickname: isWizard ? null : creature.data.nickname,
					level: creature.getLevel(),
					element: creature.getElement(),
					powerStat: creature.getStatPower(),
					healthStat: creature.getStatHealth(),
					spells: creature.getCurrentBamSpells().map(toSpell),
					affixes: affixes,
					health: Math.min(health, maxHealth),
					maxHealth: maxHealth
				}));
			});
			return units;
		}

		function petUnit(id, affixID, nickname) {
			var Pet = load(55).a,
				creature = new Pet(prodigy.game, { ID: id, level: player().getLevel() });
			return baseUnit({
				type: engine.EUnitType.Pet,
				appearance: { ID: id },
				nickname: nickname || null,
				level: creature.getLevel(),
				element: creature.getElement(),
				powerStat: creature.getStatPower(),
				healthStat: creature.getStatHealth(),
				spells: creature.getCurrentBamSpells().map(toSpell),
				affixes: _.compact([ toAffix(affixID) ])
			});
		}

		function guardianUnit(id) {
			var boss = data("boss", id);
			return baseUnit({
				type: engine.EUnitType.Boss,
				appearance: { ID: id },
				name: services.get(load(1).GameIdentifiers.LocalizationService).getText(boss.nameKey),
				level: player().getLevel(),
				element: boss.element,
				powerStat: boss.powerStat,
				healthStat: boss.healthStat,
				spells: boss.spells.map(function(spellID) { return toSpell({ ID: spellID }); }),
				affixes: _.compact(boss.affixIDs.map(toAffix)),
				xpReward: boss.starReward
			});
		}

		function rollLoot(tableID) {
			return new shared.ItemTable([ data("itemTable", tableID) ]).getUniqueItems(1, itemStorage);
		}

		// Enemy team, loot and AI skill for each kind of battle the client can request.
		function opponents(request) {
			if (request.type === "guardian") {
				var guardianID = data("generic", 8).tiers[runeData().egInfo.tier].guardianId;
				return {
					units: [ guardianUnit(guardianID) ],
					loot: rollLoot(data("boss", guardianID).lootTableID),
					skill: SKILL.guardian
				};
			}
			if (request.type === "bounty-boss") {
				var run = currentRun(),
					bounty = run.bounties[run.bountyIdx];
				return {
					units: [ petUnit(bounty.petID, bounty.affixID, bounty.name) ],
					loot: clone(bounty.bountyLoot),
					skill: SKILL["bounty-boss"]
				};
			}
			// The map builds its monsters from the same seed, so these match what the player saw.
			var encounter = new shared.EncounterGenerator(dataProvider, request.seed, request.difficulty, bountyElement());
			return {
				units: encounter.monsterIDs.map(function(id) { return petUnit(id, encounter.affixID); }),
				loot: encounter.loot,
				skill: SKILL[request.difficulty] || SKILL.medium
			};
		}

		function bountyElement() {
			var run = currentRun(),
				bounty = run && run.bounties[run.bountyIdx];
			return bounty ? data("pet", bounty.petID).element : undefined;
		}

		function createBattle(request) {
			var constants = data("generic", 5),
				mode = new engine.StandardBattleMode(constants, engine.createDefaultBattleCalculationsConfig(), engine.createDefaultBattleConfigurations()),
				enemy = opponents(request),
				home = { energy: Math.max(1, player().getEnergy()), units: homeUnits(request) },
				away = { energy: 1, units: enemy.units };
			mode.initializeTeams(home, away);
			mode.homeTeam.getMembers().forEach(function(unit, index) {
				unit.getStat(engine.EUnitStatFilter.Unit, engine.EUnitStat.BaseHP).setBaseValue(home.units[index].maxHealth);
				unit.reapplyAffixes();
				unit.health.setHealth(home.units[index].health);
			});
			mode.awayTeam.getMembers().forEach(function(unit, index) {
				var schema = away.units[index],
					hp = unit.getStat(engine.EUnitStatFilter.Unit, engine.EUnitStat.BaseHP);
				hp.setValue(Math.round(hp.getValue()));
				unit.health.healToFull();
				schema.health = schema.maxHealth = unit.health.maximum;
			});
			battle = {
				id: _.uniqueId(ROOM_PREFIX),
				type: request.type,
				mode: mode,
				loot: enemy.loot,
				skill: enemy.skill,
				potions: new Map()
			};
			return { id: battle.id, status: "in-progress", homeState: home, awayState: away, constants: constants };
		}

		function indexOf(team, unit) {
			return team.getMembers().indexOf(unit);
		}

		function living(team) {
			return team.getMembers().filter(function(unit) { return !unit.isDefeated(); });
		}

		function potionAmount(unit, type, element) {
			var affix = battle.potions.get(unit);
			if (!affix || affix.type !== type) return 0;
			return affix.elements && affix.elements.indexOf(element) < 0 ? 0 : affix.amount;
		}

		function modify(instance, fraction) {
			if (fraction) instance.applyDamageInstanceModification({ damageDelta: instance.getDamage() * fraction });
		}

		function strike(caster, spell, targetTeam, target, missed, nFactor) {
			var flags = engine.EDamageInformation,
				potion = shared.EPotionAffixType,
				instance = new engine.DamageInstance(battle.mode.battleCalculations.getSpellDamage(caster, spell), spell, target);
			battle.mode.globalDamageModifiers.forEach(function(modifier) { modifier.applyTo(instance); });
			spell.onCreateDamageInstance(instance);
			target.onDamageInstanceReceived(instance);
			modify(instance, rules.nFactorMap[nFactor] || 0);
			modify(instance, potionAmount(caster, potion.DamageBonus));
			modify(instance, -potionAmount(target, potion.DamageReduction));
			modify(instance, -potionAmount(target, potion.ElementalDamageResistance, spell.getElement()));
			if (instance.damageInstanceModificationsHistory.some(function(change) {
				return change.sourceModifier instanceof engine.CriticalHitModifier;
			})) instance.setDamageInformationFlag(flags.CriticalHit);
			if (missed) instance.setDamageInformationFlag(flags.Missed);
			target.applyDamageInstance(instance);
			var hit = !instance.isDamageInformationFlagSet(flags.Missed);
			return {
				targetUnit: indexOf(targetTeam, target),
				deltaHealth: hit ? instance.getRoundedDamage() : 0,
				finalHealth: Math.max(0, Math.round(target.health.current)),
				effect: instance.getDamageInformation(),
				nFactor: nFactor
			};
		}

		function cast(side, team, targetTeam, caster, spell, missed, nFactor) {
			var targets = spell.getTarget() === engine.ESpellTarget.Team ? living(targetTeam) : [ targetTeam.getActiveMember() ];
			return {
				team: side,
				type: "castSpell",
				id: spell.getId(),
				targetData: targets.map(function(target) {
					return strike(caster, spell, targetTeam, target, missed, nFactor);
				})
			};
		}

		function changeEnergy(side, team, delta) {
			team.energy.applyEnergyDelta(delta);
			return {
				team: side,
				type: "modifyEnergy",
				targetData: [ { deltaEnergy: delta, finalEnergy: team.energy.current } ]
			};
		}

		function switchTo(side, team, index) {
			team.setActiveMember(team.getMembers()[index]);
			return { team: side, type: "switchActiveUnit", targetData: [ { index: index } ] };
		}

		function advantage(element, target) {
			var kinds = engine.EElementalAdvantage,
				result = battle.mode.battleConstants.getElementalAdvantage(element, target.getElement());
			return result === kinds.Strong ? 1 : result === kinds.Weak ? -1 : 0;
		}

		function spellScore(spell, targetTeam) {
			var targets = spell.getTarget() === engine.ESpellTarget.Team ? living(targetTeam) : [ targetTeam.getActiveMember() ];
			return _.sumBy(targets, function(target) {
				return 1 + .1 * advantage(spell.getElement(), target) + .1 * spell.getTier();
			});
		}

		function enemyTurn(actions) {
			var side = engine.EBattleTeam.Away,
				team = battle.mode.awayTeam,
				foes = battle.mode.homeTeam;
			if (team.getActiveMember().isDefeated()) {
				var next = _.maxBy(living(team), function(unit) {
					return _.max(unit.getSpells().map(function(spell) { return spellScore(spell, foes); }));
				});
				actions.push(switchTo(side, team, indexOf(team, next)));
			}
			var caster = team.getActiveMember(),
				options = caster.getSpells().filter(function(spell) { return spell.getEnergyCost() <= team.energy.current; });
			if (options.length > 0) {
				var smart = Math.random() * 10 < battle.skill,
					spell = smart ? _.maxBy(options, function(option) { return spellScore(option, foes); }) : _.sample(options);
				actions.push(cast(side, team, foes, caster, spell, rules.rollMissChance(battle.skill), 1));
				actions.push(changeEnergy(side, team, 1 - spell.getEnergyCost()));
			} else actions.push(changeEnergy(side, team, 1));
		}

		function useConsumable(id) {
			var item = data("item", id),
				team = battle.mode.homeTeam,
				targets = item.target === shared.EBattleConsumableTarget.Team ? living(team) : [ team.getActiveMember() ];
			return {
				team: engine.EBattleTeam.Home,
				type: "useConsumable",
				id: id,
				targetData: targets.map(function(unit) {
					var before = unit.health.current,
						hp = unit.getStat(engine.EUnitStatFilter.Unit, engine.EUnitStat.BaseHP);
					if (item.type === shared.EBattleConsumableType.Food) {
						unit.health.setHealth(Math.min(unit.health.maximum, before + Math.round(unit.health.maximum * item.healAmount)));
					} else {
						battle.potions.set(unit, item.affix);
						if (item.affix.type === shared.EPotionAffixType.HealthBonus) {
							var bonus = Math.round(unit.health.maximum * item.affix.amount);
							hp.setBaseValue(hp.getBaseValue() + bonus);
							hp.setValue(hp.getBaseValue());
							unit.health.setHealth(before + bonus);
						} else {
							var critical = item.affix.type === shared.EPotionAffixType.BonusCriticalHitChance;
							unit.getStat(engine.EUnitStatFilter.DamageSource, engine.EDamageSourceStat.CriticalHitChance)
								.setBaseValue(critical ? item.affix.amount : rules.criticalChance);
							unit.reapplyAffixes();
						}
					}
					return {
						targetUnit: indexOf(team, unit),
						deltaHealth: unit.health.current - before,
						finalHealth: unit.health.current,
						maxHealth: unit.health.maximum
					};
				})
			};
		}

		function epicCaster(petID) {
			var schema = petUnit(petID);
			return new engine.Unit(schema, battle.mode.battleConstants, battle.mode.battleCalculations);
		}

		function doBattleAction(request) {
			var side = engine.EBattleTeam.Home,
				team = battle.mode.homeTeam,
				foes = battle.mode.awayTeam,
				input = request.data,
				actions = [],
				endsTurn = true,
				action;
			switch (request.action) {
			  case "castSpell":
			  case "castEpicAttack":
				var epic = request.action === "castEpicAttack",
					caster = epic ? epicCaster(input.epicID) : team.getActiveMember(),
					spell = _.find(caster.getSpells(), function(known) { return known.getId() === input.id; }) ||
						new engine.UnitSpell(toSpell({ ID: input.id }), caster);
				action = cast(side, team, foes, caster, spell, !input.questionCorrect, input.nFactor);
				if (epic) _.assign(action, { type: "castEpicAttack", epicID: input.epicID });
				actions.push(action);
				if (!epic && input.energy > 0) actions.push(changeEnergy(side, team, -input.energy));
				break;

			  case "switchActiveUnit":
				actions.push(switchTo(side, team, input.index));
				endsTurn = !input.defeated;
				break;

			  case "useConsumable":
				actions.push(useConsumable(input.id));
				endsTurn = false;
			}
			if (endsTurn && !foes.isDefeated()) {
				enemyTurn(actions);
				actions.push(changeEnergy(side, team, 1));
			}
			var response = {
				id: battle.id,
				actionID: request.actionID,
				actions: actions,
				status: foes.isDefeated() ? "home-win" : team.isDefeated() ? "away-win" : "in-progress",
				lootSecure: [],
				lootUnSecure: []
			};
			if (response.status === "home-win") awardVictory(response);
			return response;
		}

		function awardVictory(response) {
			// Runes belong to the "server"; the client adds everything else to the backpack itself.
			var loot = _.partition(battle.loot, { type: "orb" });
			response.lootSecure = loot[0];
			response.lootUnSecure = loot[1];
			loot[0].forEach(function(rune) { addRune(rune.ID, rune.quantity); });
			if (battle.type === "bounty-boss") currentRun().status = "finished";
			if (battle.type === "guardian") {
				var info = runeData().egInfo;
				info.tier = Math.min(info.tier + 1, data("generic", 8).maxTier);
				// Unclaimed bounties were rolled for the previous tier.
				runeData().runs = [];
			}
			saveRuneData();
		}

		// ------------------------------------------------------------------
		// Rune Run: request routing
		// ------------------------------------------------------------------

		var routes = {
			"v1/initializeCharacter": runeData,
			getCharacter: runeData,
			listBountyRuns: listRuns,
			acceptBounty: function(request) {
				_.assign(currentRun(), {
					bountyIdx: request.bountyIdx,
					loadoutIdx: request.loadoutIdx,
					pets: request.pets,
					status: "accepted"
				});
				saveRuneData();
				return {};
			},
			abandonBounty: function() {
				_.assign(currentRun(), { bountyIdx: -1, loadoutIdx: -1, pets: [], status: "abandoned" });
				saveRuneData();
				return {};
			},
			updateLoadouts: function(request) {
				runeData().loadouts = clone(request.loadouts);
				saveRuneData();
				return {};
			},
			"v1/initOrbs": function(request) {
				request.orbs.forEach(function(rune) { addRune(rune.ID, rune.quantity); });
				return { inventory: runeData().inventory };
			},
			createBattle: createBattle,
			doBattleAction: doBattleAction
		};

		var localClient = {
			sendRequest: function(request) {
				var result, status = 200;
				try {
					result = routes[request.route](request.body);
				} catch (error) {
					console.error("Offline server: " + request.route + " failed", error);
					status = 500;
				}
				return Promise.resolve({
					wasSuccessful: function() { return status === 200; },
					getHttpStatusCode: function() { return status; },
					getData: function() { return result; }
				});
			}
		};

		// Every service that talked to the "cortex" server: character, bounties, loadouts, runes, battles.
		[ "762-35d5", "016-b6b5", "612-9245", "a43-21b3", "fa3-7eef" ].forEach(function(id) {
			var service = services.get(id);
			service._httpClient = localClient;
			service.createRequest = function(method, route, body) {
				var request = {
					route: route,
					body: body,
					addResponseInterceptor: function() { return request; }
				};
				return request;
			};
		});

		// Always read the live save, so loading another character switches its runes too.
		Object.defineProperty(services.get("c85-4845"), "data", { get: runeData });

		// ------------------------------------------------------------------
		// Arena: season, points and leaderboard
		// ------------------------------------------------------------------

		function season(now) {
			var date = new Date(now),
				year = date.getUTCFullYear(),
				month = date.getUTCMonth();
			return {
				id: 100 * year + month + 1,
				start: Date.UTC(year, month, 1),
				end: Date.UTC(year, month + 1, 1)
			};
		}

		function week(now) {
			// Weeks are counted back from the end of the season, like the in-game timer does.
			return Math.floor((season(now).end - now) / (7 * DAY_MS));
		}

		function arenaData() {
			var now = Date.now(),
				saved = player().state.get(ARENA_STATE);
			if (!saved || saved.season !== season(now).id) {
				saved = { season: season(now).id, points: 0, week: week(now), matches: 0 };
				player().state.set(ARENA_STATE, saved);
			}
			if (saved.week !== week(now)) {
				saved.week = week(now);
				saved.matches = 0;
			}
			player().getPlayerData().arena = saved.points;
			return saved;
		}

		function leaderboard() {
			var now = Date.now(),
				current = season(now),
				saved = arenaData();
			return {
				seasonID: current.id,
				name: "Offline Season",
				startDate: new Date(current.start).toISOString(),
				endDate: new Date(current.end).toISOString(),
				currentTimeMs: now,
				points: saved.points,
				numMatches: saved.matches,
				seasonRewards: SEASON_REWARDS.map(function(reward) {
					return { type: reward.type, id: reward.id, requirement: { type: "points", value: reward.points } };
				}),
				reward: GRAND_PRIZE
			};
		}

		function award(prize) {
			if (!player().backpack.hasItem(prize.type, prize.id)) player().backpack.add(prize.type, prize.id, true);
		}

		function recordMatch(result) {
			var saved = arenaData(),
				before = saved.points,
				outcomes = load(69).a;
			saved.points += result === outcomes.Win ? ARENA_POINTS.win : result === outcomes.Draw ? ARENA_POINTS.draw : ARENA_POINTS.loss;
			if (++saved.matches === WEEKLY_MATCHES) saved.points += WEEKLY_BONUS;
			SEASON_REWARDS.forEach(function(reward) {
				if (before < reward.points && saved.points >= reward.points) award(reward);
			});
			player().state.set(ARENA_STATE, saved);
			player().getPlayerData().arena = saved.points;
			if (userRank().rank <= GRAND_PRIZE.requirement.value) award(GRAND_PRIZE);
			return { points: saved.points };
		}

		// ------------------------------------------------------------------
		// Arena: computer-controlled wizards
		// ------------------------------------------------------------------

		// The same season always produces the same wizards.
		function bot(index, level) {
			var random = shared.RandomNumberGenerator.createSeeded(season(Date.now()).id * 100 + index),
				pick = function(list) { return list[random.getInteger(list.length)]; },
				names = _.groupBy(items.data.name, "data.type"),
				gender = random.getInteger(2) ? "male" : "female",
				gear = function(type) {
					return pick(items.data[type].filter(function(item) {
						return !item.data.lockLevel || item.data.lockLevel <= level;
					})).ID;
				},
				nameID = function(type) { return pick(names[type]).ID; };
			return {
				userID: BOT_ID + index,
				level: level,
				member: 0,
				team: 0,
				points: Math.round(6500 * Math.pow(.88, index)) + random.getInteger(100),
				name: { first: nameID(0), middle: nameID(1), last: nameID(2), nick: null },
				appearance: {
					face: pick(items.data.face).ID,
					hair: { style: pick(items.data.hair.filter(function(hair) { return hair.gender === (gender === "male" ? 2 : 1); })).ID, color: pick(items.data.hairColor).ID },
					gender: gender,
					skinColor: pick(items.data.skinColor).ID,
					eyeColor: pick(items.data.eyeColor).ID,
					morph: null
				},
				equipment: { hat: gear("hat"), outfit: gear("outfit"), boots: gear("boots"), weapon: gear("weapon") },
				pets: _.times(2, function(slot) {
					return {
						ID: pick(data("generic", 4).monsterPoolPetIDs),
						level: level,
						stars: load(76).a.starsToLevel(level),
						levelCaught: level,
						team: slot + 1
					};
				})
			};
		}

		function ladder() {
			return _.times(BOT_COUNT, function(index) { return bot(index, 20 + 2 * (BOT_COUNT - index)); });
		}

		function ranking() {
			var entries = ladder().map(function(entry) { return { id: entry.userID, points: entry.points }; });
			entries.push({ id: player().userID, points: arenaData().points });
			return _.orderBy(entries, "points", "desc");
		}

		function userRank() {
			var entries = ranking(),
				index = _.findIndex(entries, { id: player().userID });
			return {
				rank: index + 1,
				points: entries[index].points,
				toNextRank: index > 0 ? entries[index - 1].points - entries[index].points + 1 : 0
			};
		}

		function characterData(ids) {
			var known = _.keyBy(ladder(), "userID"),
				self = player(),
				result = {};
			String(ids).split(",").forEach(function(id) {
				var entry = known[id];
				if (entry) result[id] = {
					appearance: _.assign({ name: entry.name }, entry.appearance),
					equipment: entry.equipment,
					isMember: false,
					data: { level: entry.level }
				};
				else if (Number(id) === self.userID) result[id] = {
					appearance: self.appearance.getData(),
					equipment: self.equipment.getData(),
					isMember: self.hasMembership(),
					data: { level: self.getLevel() }
				};
			});
			return result;
		}

		function reply(callback, value) {
			setTimeout(function() { callback && callback(value); }, 0);
			return Promise.resolve();
		}

		var network = services.get("17c-5504");
		network.initUserLeaderboard = function(success) {
			return reply(success, leaderboard());
		};
		network.getUserLeaderboard = function(success) {
			return reply(success, leaderboard());
		};
		network.P = function(result, success) {
			return reply(success, recordMatch(result));
		};
		network.getUserRank = function(id, success) {
			return reply(success, userRank());
		};
		network.getSeasonLeaderboard = function(page, limit, success) {
			return reply(success, _.assign(leaderboard(), { playerList: ranking() }));
		};
		network.getCharData = function(ids, fields, success) {
			return reply(success, characterData(ids));
		};

		// Prizes go straight to the backpack because there is no mail server to deliver them.
		var localizer = services.get(load(1).GameIdentifiers.LocalizationService),
			getText = localizer.getText,
			texts = {
				PVP_PRIZE_ACHIEVED_POPUP_MESSAGE: "Congratulations! You've earned an Arena prize!\n\n\nIt has been added to your backpack!",
				PVP_PRIZES_DISCLAIMER: "Earned prizes are added to your backpack.",
				SEASON_TOP_PLAYERS: "This season's top " + GRAND_PRIZE.requirement.value + " players will receive: {0}"
			};
		localizer.getText = function(key, value) {
			return texts[key] ? texts[key].replace("{0}", value) : getText.apply(localizer, arguments);
		};

		// ------------------------------------------------------------------
		// Arena: matchmaking and the battle room
		// ------------------------------------------------------------------

		var opponent = null,
			matchmaking = services.get("f4e-6b00"),
			room = services.get("fc1-c481"),
			joinRoom = room.join,
			broadcast = room.broadcastMessage,
			leaveRoom = room.leaveRoom,
			search = null;

		matchmaking.findOpponent = function() {
			matchmaking._isCurrentlySearching = true;
			search = setTimeout(function() {
				matchmaking._isCurrentlySearching = false;
				var level = Math.max(1, Math.min(100, player().getLevel() + _.random(-2, 2)));
				opponent = bot(_.random(0, BOT_COUNT - 1), level);
				matchmaking.onOpponentFound.dispatch({ roomId: _.uniqueId(ROOM_PREFIX), opponentData: opponent });
			}, 2e3);
		};
		matchmaking.cancelFindingOpponent = function() {
			clearTimeout(search);
			matchmaking._isCurrentlySearching = false;
		};

		function inLocalRoom() {
			return String(room.getCurrentRoomID()).indexOf(ROOM_PREFIX) === 0;
		}

		function say(action, content) {
			setTimeout(function() {
				if (inLocalRoom()) room.onMessageReceived.dispatch({ action: action, data: content || {} });
			}, 200);
		}

		function botAction(manager) {
			var team = manager.battleScreen.teams[1],
				spells = team.getCurrentSource().getCurrentBamSpells().filter(function(slot) {
					return !slot.locked && slot.ID > 0;
				}).map(toSpell).filter(function(spell) {
					return spell.energyCost <= team.getCurrentEnergy();
				}),
				spell = _.sample(spells);
			return {
				type: "spell",
				ID: spell.id,
				hit: Math.random() < .75,
				time: _.random(3e3, 15e3),
				turn: manager.turn,
				seed: _.random(0, 999999),
				energyCost: spell.energyCost
			};
		}

		room.join = function(id) {
			if (String(id).indexOf(ROOM_PREFIX) !== 0) return joinRoom.call(room, id);
			room._currentRoom = id;
			setTimeout(function() {
				if (room.getCurrentRoomID() !== id) return;
				room.onRoomJoined.dispatch(id);
				room.onPlayerJoined.dispatch(opponent.userID);
			}, 500);
		};
		room.leaveRoom = function() {
			if (!inLocalRoom()) return leaveRoom.call(room);
			var id = room._currentRoom;
			room._currentRoom = null;
			room.onRoomLeft.dispatch(id);
		};
		room.broadcastMessage = function(message) {
			if (!inLocalRoom()) return broadcast.call(room, message);
			var pvp = prodigy.game.state.states.PVP,
				manager = pvp.currentManager;
			switch (message.action) {
			  case "battle_team":
				say("battle_team", shared.ProtoBufUtils.toArray(shared.PvPTeamProto, shared.PvPTeamProto.create({
					userID: opponent.userID,
					pets: opponent.pets
				})));
				break;

			  case "player_ready":
				say("player_ready", shared.ProtoBufUtils.toArray(shared.PvPReadyProto, shared.PvPReadyProto.create({
					userID: opponent.userID
				})));
				break;

			  case "request_action":
				say("action", botAction(manager));
				break;

			  case "request_next":
				var team = pvp.teams[1];
				say("next", { type: "ready", index: team.getCurrentSource().isKnockedOut() ? team.getNextId() : undefined });
				break;

			  default:
				// Any message resets the disconnect timer, so slow answers don't forfeit the match.
				say("waiting");
			}
		};
	};
})();
