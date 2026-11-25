---
name: Reconnexion du personnel sans perdre une réservation
description: Décision de récupération de session pour un formulaire de réservation admin déjà rempli.
---

Lors d’un refus d’autorisation pendant la réservation admin, conserver le formulaire dans son onglet et ouvrir la connexion dans un autre onglet. Après reconnexion, recharger les disponibilités avant de permettre une nouvelle soumission explicite.

**Why:** Une session peut ne plus être active alors que le calendrier et le formulaire restent ouverts. Une redirection immédiate ferait perdre la saisie ; attribuer le refus aux dates ou supprimer le contrôle admin serait incorrect. Garder le brouillon en mémoire évite de persister les coordonnées du client dans le stockage du navigateur.

**How to apply:** Distinguer une autorisation absente d’un vrai conflit de créneau. Ne pas allonger la durée de session, supprimer les contrôles d’accès ou soumettre automatiquement une réservation pour masquer ce problème.
