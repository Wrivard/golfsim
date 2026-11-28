# Historique des réservations — activation contrôlée

## État livré

La migration additive a été appliquée à Neon le 27 novembre 2026 après accord
explicite et vérification de la cible Vercel de production. La table privée,
ses index, ses contraintes et le refus des UPDATE/DELETE/TRUNCATE ont été
vérifiés. L’entrée temporaire de vérification a été annulée : le journal est vide.
Aucune réservation existante ni variable d’environnement n’a été modifiée ;
aucun push ou déploiement n’a été effectué lors de cette opération.

`BOOKING_HISTORY_ENABLED` est désactivé par défaut. Pour activer le code livré,
vérifier que cette variable vaut exactement `true` sur Vercel. L’admin indique sinon
« Historique non activé », pas « aucune action n’a eu lieu ».

## Accord requis avant chaque changement de production

1. Confirmer le projet Vercel **golfsim**, son domaine de production et la base
   Neon réellement utilisée par ce déploiement. Ne pas utiliser la base intégrée
   Replit ni basculer vers Supabase pour cette opération.
2. Obtenir l’accord explicite pour la migration additive et vérifier les
   possibilités de sauvegarde/restauration disponibles dans le projet Neon.
3. Après accord seulement, exécuter `ops/booking-history.sql` dans la bonne base.
   Le script crée une table, ses index et sa protection append-only. Il ne
   modifie ni ne supprime aucune réservation, fermeture, configuration ou compte.
4. Vérifier la présence des colonnes/index, le déclencheur interdisant
   UPDATE/DELETE/TRUNCATE et l’accès en lecture/INSERT du rôle serveur.
5. Après accord de publication, publier le code sur Vercel et activer la variable
   serveur non secrète `BOOKING_HISTORY_ENABLED=true` sur **ce** déploiement.
   Ne pas l’activer avant la migration. Une variable locale ne configure pas
   automatiquement Vercel. Un push peut déclencher une publication Git :
   vérifier cette configuration avant de pousser.
6. Vérifier en lecture que l’admin authentifié affiche l’historique et qu’un
   visiteur non connecté reçoit 401. Tout essai de création/modification/
   suppression de production demande un accord distinct et doit être identifié
   comme essai ; ne pas envoyer de courriel ou d’événement Google de test
   sans cet accord.

**Ne pas utiliser `db:push`, un reset, un seed ni du DDL au démarrage/build.**
Les workflows et le build n’exécutent pas ce script.

## Comportement et limites

- Une création produit d’abord une trace de début, puis une confirmation après
  l’association Google + base ; une compensation ou un échec n’est pas une
  confirmation. Un import Google est identifié séparément.
- Chaque mutation locale et sa trace sont dans la même transaction. Une panne
  du journal activé fait échouer/annuler cette mutation locale au lieu de la
  présenter comme enregistrée sans trace. Les appels Google ne sont pas une
  transaction PostgreSQL ; les compensations existantes restent nécessaires.
- Une trace d’échec isolée reste une tentative au mieux si le journal lui-même
  est en panne ; un avertissement technique est émis, sans inventer une trace
  durable. La mutation locale concernée n’est pas validée sans sa trace.
- Une création interrompue entre Google et la base peut donc nécessiter une
  vérification manuelle. L’historique distingue le début et la confirmation ;
  il ne transforme pas une réponse réseau perdue en certitude d’échec.
- Les traces conservent date, heure, durée, baie, joueurs, référence Google,
  origine et compte admin connu, pas les coordonnées/notes client. Un changement
  de coordonnées/notes est signalé sans conserver leurs anciennes valeurs.
- Un compte partagé identifie le compte, jamais l’employé qui l’utilisait.
  Une modification externe Google n’attribue pas un auteur inconnu à un employé.
- Les traces restent après suppression d’une réservation ou changement de
  calendrier. Aucun historique antérieur n’est inventé. L’accès est privé,
  en lecture seule côté interface/API, sans export public ni purge automatique.
- Une absence dans `events.list` n’efface plus à elle seule une réservation :
  lecture directe de l’événement, puis retrait sur 404/410 confirmé ou événement
  explicitement annulé. Les erreurs/absences ambiguës conservent la réservation,
  laissent la source en attente et sont signalées comme synchronisation incomplète.
  Les vérifications directes sont limitées à huit par passage (quatre en parallèle).
  Chaque lecture directe expire après huit secondes sans relance automatique.
- La lecture de l’historique ne prend pas le verrou de synchronisation Google,
  afin de rester consultable pendant une synchronisation lente ou interrompue.
- Une suppression admin avec erreur Google autre que 404/410 retourne désormais
  503 et garde la ligne locale. Un événement déjà absent peut être retiré
  localement. Les imports comparent aussi les dates, pas seulement les heures,
  pour ne pas bloquer à tort un créneau occupé une autre journée.

## Désactivation sans perte de données

En cas de problème, désactiver la variable sur Vercel et republier selon sa
procédure. Les traces et réservations déjà enregistrées restent intactes.
Les nouvelles opérations ne seront plus journalisées pendant la désactivation ;
cette période ne pourra pas être reconstruite ensuite.
Ne jamais supprimer la table pour désactiver l’interface.
