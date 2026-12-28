// Smart Hospital Specialty Recommendation Engine

export function recommendSpecialty(symptoms, age) {
    const text = symptoms.toLowerCase();

    const child = Number(age) < 18;

    const boneKeywords = [
        "bone", "bones", "fracture", "joint",
        "joint pain", "knee pain", "back pain",
        "bone weakness", "weak bones"
    ];

    const heartKeywords = [
        "heart", "chest pain", "palpitations",
        "heartbeat", "blood pressure"
    ];

    const pediatricKeywords = [
        "child", "baby", "kid", "infant",
        "toddler", "school child"
    ];

    const hasBoneSymptoms = boneKeywords.some(word => text.includes(word));
    const hasHeartSymptoms = heartKeywords.some(word => text.includes(word));
    const hasChildSymptoms = pediatricKeywords.some(word => text.includes(word));

    // Age-based recommendation takes priority for children.
    if (child || hasChildSymptoms) {
        return {
            specialty: "Pediatrics",
            reason: "The patient may require assessment by a pediatric specialist."
        };
    }

    if (hasHeartSymptoms) {
        return {
            specialty: "Cardiology",
            reason: "Heart-related symptoms detected."
        };
    }

    if (hasBoneSymptoms) {
        return {
            specialty: "Orthopedics",
            reason: "Bone or joint-related symptoms detected."
        };
    }

    return {
        specialty: "General Medicine",
        reason: "No specific specialty keywords identified."
    };
}