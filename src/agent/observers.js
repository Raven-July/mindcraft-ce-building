import settings from './settings.js';

export function isObserver(name) {
    return typeof name === 'string' && Array.isArray(settings.observer_players) &&
        settings.observer_players.some(player => typeof player === 'string' && player.toLowerCase() === name.toLowerCase());
}
